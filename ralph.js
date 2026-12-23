#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { createReadStream, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  codexEventKey,
  createCodexSessionTailer,
} from "./codex-session-events.js";
import {
  claudeSubagentResultItem,
  claudeResumedSubagentStartItem,
  claudeSubagentStartItem,
  isClaudeAsyncSubagentLaunch,
  parseClaudeTaskNotification,
} from "./claude-subagent-events.js";
import {
  evaluatePendingCheckpointProgress,
  evaluateStageProgress,
  normalizePendingCheckpoint,
  pendingCheckpointForTarget,
  stageSnapshot,
  updatePendingCheckpoint,
} from "./checkpoint-progress.js";
import {
  describeGateCommand,
  describeProgressCondition,
  formatGateReport,
  normalizeProgressPace,
  turnElapsedMinutes,
} from "./progress-gate.js";
import {
  checkpointReviewDue,
  checkpointReviewStateForTarget,
  markCheckpointReviewed,
  normalizeCheckpointReviewState,
  recordAcceptedCheckpoint,
} from "./checkpoint-review.js";
import {
  clearPersistedLimitWait,
  parseCodexUsageLimitResetAt,
  readPersistedLimitWait,
  writePersistedLimitWait,
} from "./provider-limit-wait.js";
import {
  buildSystemdScopeSpawn,
  normalizeCpuQuota,
  stopSystemdScope,
} from "./systemd-scope.js";
import "./ralph-viz/test-progress-evidence.js";
import "./ralph-viz/turn-lifecycle.js";
import {
  assertCodexGoalComplete,
  codexSessionTaskCompletion,
  requiresCodexGoalCompletion,
} from "./codex-goal-completion.js";
import { readResumableCodexGoal } from "./codex-goal-resume.js";
import { interruptedCodexAuthentication, isCodexAuthenticationError } from "./codex-auth-recovery.js";
import { isCodexProviderInterruption, normalizeCodexProviderInterruption } from "./codex-provider-recovery.js";
import { isSafetyStop } from "./provider-safety-stop.js";
import { runCodexGoalHost } from "./codex-goal-host.js";
import { ClaudeGoalFeedback, claudeGoalRejectionReason } from "./claude-goal-compaction.js";
import { createClaudeResponseWatchdog } from "./claude-response-watchdog.js";
import { UnrealAgentEventConverter } from "./unreal-agent-events.js";
import { StrandsAgentEventConverter } from "./strands-agent-events.js";
import { AGY_DEFAULT_MODEL, AgyEventConverter, agyModelEffort } from "./agy-events.js";
import {
  buildSessionIsolationSpawn as buildIsolationSpawn,
  normalizePrivateWriteSettings,
  preparePrivateWriteDirectory,
} from "./session-isolation.js";

const TEST_PROGRESS_EVIDENCE = globalThis.RALPH_TEST_PROGRESS_EVIDENCE;
const TURN_LIFECYCLE = globalThis.RALPH_TURN_LIFECYCLE;

const RALPH_DIR = path.dirname(fileURLToPath(import.meta.url));
let CODEX_DIR = process.env.CODEX_HOME ?? path.join(os.homedir(), ".codex");
const CODEX_TASK_COMPLETE_SETTLE_MS = 2000;
const CODEX_GOAL_CONTINUATION_GRACE_MS = 60_000;
const CODEX_SESSION_WATCH_TAIL_BYTES = 4 * 1024 * 1024;
const STAGE_COUNT_HINTS_TAIL_BYTES = 64 * 1024 * 1024;
const EVENT_LOG_TURN_TAIL_BYTES = 16 * 1024 * 1024;
const CODEX_RESUME_STDOUT_SILENCE_MS = 5000;
const CODEX_RESUME_SESSION_FALLBACK_POLL_MS = 1000;
const CODEX_INCOMPLETE_TASK_RETRY_MAX = Number(
  process.env.RALPH_CODEX_INCOMPLETE_TASK_RETRY_MAX ?? 20,
);
const CLAUDE_LIMIT_RETRY_MAX = 20;
const CLAUDE_LIMIT_RESET_BUFFER_MS = Number(process.env.RALPH_CLAUDE_LIMIT_RESET_BUFFER_MS ?? 90_000);
const CLAUDE_LIMIT_MIN_WAIT_MS = Number(process.env.RALPH_CLAUDE_LIMIT_MIN_WAIT_MS ?? 60_000);
const CLAUDE_LIMIT_MAX_WAIT_MS = 12 * 60 * 60 * 1000;
const CLAUDE_LIMIT_FALLBACK_WAIT_MS = 15 * 60 * 1000;
const CODEX_LIMIT_RETRY_MAX = Number(process.env.RALPH_CODEX_LIMIT_RETRY_MAX ?? 20);
const CODEX_LIMIT_RESET_BUFFER_MS = Number(process.env.RALPH_CODEX_LIMIT_RESET_BUFFER_MS ?? 90_000);
const CODEX_LIMIT_MIN_WAIT_MS = Number(process.env.RALPH_CODEX_LIMIT_MIN_WAIT_MS ?? 60_000);
const CODEX_LIMIT_MAX_WAIT_MS = Number(
  process.env.RALPH_CODEX_LIMIT_MAX_WAIT_MS ?? 8 * 24 * 60 * 60 * 1000,
);
const CODEX_LIMIT_FALLBACK_WAIT_MS = Number(
  process.env.RALPH_CODEX_LIMIT_FALLBACK_WAIT_MS ?? 15 * 60 * 1000,
);
const CLAUDE_INCOMPLETE_GOAL_RETRY_MAX = Number(process.env.RALPH_CLAUDE_INCOMPLETE_GOAL_RETRY_MAX ?? 20);
const CLAUDE_SYSTEM_PROMPT_FD = 3;
const CLAUDE_SYSTEM_PROMPT_FD_PATH = `/dev/fd/${CLAUDE_SYSTEM_PROMPT_FD}`;
const CLAUDE_SYSTEM_PROMPT_ISOLATED_PATH = "/tmp/ralph-claude-system-prompt";
const PROVIDER_TRANSIENT_RETRY_MAX = Number(
  process.env.RALPH_PROVIDER_TRANSIENT_RETRY_MAX ??
  process.env.RALPH_CODEX_TRANSIENT_RETRY_MAX ??
  20,
);
const PROVIDER_TRANSIENT_RETRY_INITIAL_MS = Number(
  process.env.RALPH_PROVIDER_TRANSIENT_RETRY_INITIAL_MS ??
  process.env.RALPH_CODEX_TRANSIENT_RETRY_INITIAL_MS ??
  60_000,
);
const PROVIDER_TRANSIENT_RETRY_MAX_WAIT_MS = Number(
  process.env.RALPH_PROVIDER_TRANSIENT_RETRY_MAX_WAIT_MS ??
  process.env.RALPH_CODEX_TRANSIENT_RETRY_MAX_WAIT_MS ??
  15 * 60 * 1000,
);
const PROVIDER_TRANSIENT_RETRY_BACKOFF_FACTOR = Number(
  process.env.RALPH_PROVIDER_TRANSIENT_RETRY_BACKOFF_FACTOR ??
  process.env.RALPH_CODEX_TRANSIENT_RETRY_BACKOFF_FACTOR ??
  2,
);
// How many turns in a row may be lost to OOM kills before the loop gives up.
const OOM_RECOVERY_MAX = Number(process.env.RALPH_OOM_RECOVERY_MAX ?? 3);
// A provider can terminate itself with an over-broad kill command. Retry the
// interrupted Ralph turn, but cap attempts so a persistent crash cannot loop.
const SIGTERM_RECOVERY_MAX = Number(process.env.RALPH_SIGTERM_RECOVERY_MAX ?? 3);
const RESOURCE_SCOPE_UNIT = Symbol("ralphResourceScopeUnit");
const RESOURCE_SCOPE_CLEANUP = Symbol("ralphResourceScopeCleanup");
const DEFAULT_TEMPLATE_DIR = path.join(RALPH_DIR, "templates");
const PARTIAL_TEMPLATE_KINDS = {
  defaultPrompt: {
    fileSuffix: "default",
    defaultFileName: "default.md",
  },
};

const DEFAULT_PROMPT = `Read AGENTS.md and follow it exactly. Starting from the current repository state which has stubs of the desired compiler implementation.
Follow the checked-in tests and assignment instructions, even when they differ from newer-standard behavior.

Ralph is using \`{{testCommand}}\` as the test command for this loop. The configured command template is \`{{testCommandTemplate}}\`.
For assignment-specific work, get \`{{testCommand}}\` to fully pass before returning.

## Current State

{{currentState}}

Make the implementation efficient. Minimize duplicated code. Put shared code in \`dev/src/\` and reuse it as much as practical.

Commit cohesive progress as you go rather than waiting for a single end-of-assignment commit. Before handing control back, ensure intended work is committed and \`git status --short\` is empty.`;

const DEFAULT_CONFIG = {
  baseDir: "/work",
  name: "cppgm",
  provider: "codex",
  testCommand: "make test",
  checks: null,
  phases: null,
  driverMode: "standard",
  testSubsets: null,
  autoTestSubsets: false,
  autoTestSubsetThreshold: 20,
  autoTestSubsetMaxFiles: 0,
  autoTestSubsetTargetFiles: 0,
  extraStages: [],
  initialStage: null,
  initialSubset: null,
  stopAfterStage: null,
  maxTurns: 1000,
  stateBaseDir: ".ralph",
  model: "gpt-5.3-codex",
  reasoningEffort: "high",
  sandboxMode: "danger-full-access",
  approvalPolicy: "never",
  networkAccessEnabled: true,
  webSearchEnabled: false,
  additionalDirectories: [],
  outputTailChars: 20000,
  codexPath: "codex",
  codexHome: null,
  unrealPath: "unreal-agent-runner",
  strandsPath: path.join(RALPH_DIR, "prototypes", "strands-codex", "runner.js"),
  strandsDefaultModel: "gpt-6-luna",
  claudePath: "claude",
  claudeDefaultModel: "claude-fable-5",
  claudeCompactOnIncompleteGoal: true,
  claudeGoalCompactionWindowMs: 10 * 60_000,
  agyPath: "agy",
  antigravityPython: "python3",
  antigravityScriptPath: path.join(RALPH_DIR, "scripts", "antigravity-turn.py"),
  antigravitySdkPath: null,
  antigravityHarnessPath: null,
  antigravitySaveDir: null,
  antigravityAppDataDir: null,
  antigravitySkillsPaths: [],
  antigravityAllowAll: true,
  antigravityStructuredFinish: true,
  antigravityMockResponse: null,
  antigravityDefaultModel: "gemini-3.5-flash",
  antigravityRequestDelayMs: 0,
  loopGoalsEnabled: true,
  goalTokenBudget: null,
  freshThreadPerTurn: false,
  recoverOnSafetyStop: true,
  safetyStopRecoveryMax: null,
  eventLogScope: "thread",
  autoCommitOnPassingChecks: false,
  testTimeoutRetries: 0,
  useExistingWorkdir: false,
  sessionIsolation: {
    enabled: false,
    backend: "bwrap",
    readOnlyRoot: true,
    privateTmp: true,
  },
  // Cap the memory of each agent turn (and every subcommand it spawns) inside a
  // transient systemd scope/cgroup so a runaway allocation triggers a
  // cgroup-local OOM kill instead of the kernel's global OOM killer taking down
  // the ralph loop itself. With oomGroup:false the scope uses OOMPolicy=continue,
  // so the kernel kills the single largest task in the cgroup — normally the
  // runaway subcommand — leaving the agent (and the loop) alive. Requires
  // systemd + cgroup v2 + a delegated memory controller; falls back to an
  // unbounded spawn (with a log line) when those are unavailable.
  resourceLimits: {
    enabled: true,
    backend: "systemd-run",
    // Aggregate cap for the WHOLE agent turn (the provider CLI plus every
    // subcommand it spawns — e.g. all jobs of a parallel `make -jN`), not
    // per-process. Sized to leave headroom for the OS + ralph on a 125G box
    // while still tripping on a genuine runaway.
    memoryMax: "64G",
    memorySwapMax: "0",
    cpuQuota: null,
    oomGroup: false,
    cleanupTimeoutSec: 2,
  },
};
const DEFAULT_REPO_URL = "git@github.com:anotherjesse/cppgm.git";
const DEFAULT_BASE_BRANCH = "main";

const CONFIG_PATH = path.resolve(process.cwd(), process.env.RALPH_CONFIG ?? "ralph.config.json");

let CONFIG = null;
let PRIVATE_WRITE_LAYOUT = null;
let STATE_PATH = null;
let TEST_LOG_PATH = null;
let CHECK_LOG_DIR_PATH = null;
let EVENTS_DIR_PATH = null;
let LIMIT_WAIT_PATH = null;
let PROMPT_PARTIALS = {};
let TEST_STAGE_NAMES = [];
let STAGE_COUNT_HINTS = new Map();
let AUTO_TEST_SUBSETS = new Map();
const ACTIVE_CHILD_PROCESSES = new Set();
let shutdownInProgress = false;

function defaultModelForProvider(provider) {
  if (provider === "agy") {
    return AGY_DEFAULT_MODEL;
  }
  if (provider === "claude") {
    return DEFAULT_CONFIG.claudeDefaultModel;
  }
  if (provider === "antigravity") {
    return DEFAULT_CONFIG.antigravityDefaultModel;
  }
  if (provider === "strands") {
    return DEFAULT_CONFIG.strandsDefaultModel;
  }
  return DEFAULT_CONFIG.model;
}

function resolvePhaseAgentProfile(phase) {
  const override = phase?.agent ?? {};
  const provider = override.provider ?? CONFIG.provider;
  const model = override.model ??
    (provider === CONFIG.provider ? CONFIG.model : defaultModelForProvider(provider));
  const reasoningEffort = (provider === "agy" ? agyModelEffort(model) : null) ??
    override.reasoningEffort ?? CONFIG.reasoningEffort;
  return { provider, model, reasoningEffort };
}

function normalizeAgentProfileState(value) {
  if (!value || typeof value !== "object") {
    return null;
  }
  const provider = typeof value.provider === "string" ? value.provider : null;
  const model = typeof value.model === "string" ? value.model : null;
  const reasoningEffort = typeof value.reasoningEffort === "string"
    ? value.reasoningEffort
    : null;
  return provider && model ? { provider, model, reasoningEffort } : null;
}

function sameAgentProfile(left, right) {
  return Boolean(left && right &&
    left.provider === right.provider &&
    left.model === right.model &&
    (left.reasoningEffort ?? null) === (right.reasoningEffort ?? null));
}

function buildThreadOptions(agentProfile) {
  return {
    workingDirectory: CONFIG.workdir,
    sandboxMode: CONFIG.sandboxMode,
    approvalPolicy: CONFIG.approvalPolicy,
    networkAccessEnabled: CONFIG.networkAccessEnabled,
    webSearchEnabled: CONFIG.webSearchEnabled,
    ...(agentProfile.model ? { model: agentProfile.model } : {}),
    ...(agentProfile.reasoningEffort
      ? { modelReasoningEffort: agentProfile.reasoningEffort }
      : {}),
    ...(CONFIG.additionalDirectories.length > 0
      ? { additionalDirectories: CONFIG.additionalDirectories }
      : {}),
    claudeCompactOnIncompleteGoal: CONFIG.claudeCompactOnIncompleteGoal,
    claudeGoalCompactionWindowMs: CONFIG.claudeGoalCompactionWindowMs,
  };
}

async function main() {
  if (process.argv[2] === "gate") {
    await runGateCommand();
    return;
  }
  installProcessSignalHandlers();
  CONFIG = await loadConfig();
  PRIVATE_WRITE_LAYOUT = preparePrivateWriteDirectory({
    isolation: CONFIG.sessionIsolation,
    workdir: CONFIG.workdir,
    stateDir: CONFIG.stateDir,
    additionalDirectories: CONFIG.additionalDirectories,
    providerDirectories: providerStateDirectories(),
  });
  if (PRIVATE_WRITE_LAYOUT) {
    log(`Private write root: ${PRIVATE_WRITE_LAYOUT.root} ` +
      `(capacity guard=${CONFIG.sessionIsolation.privateWriteMaxBytes ?? "none"}; provider state excluded)`);
  }
  PROMPT_PARTIALS = await loadPromptPartials();
  STATE_PATH = path.join(CONFIG.stateDir, "state.json");
  TEST_LOG_PATH = path.join(CONFIG.stateDir, "last-test.log");
  CHECK_LOG_DIR_PATH = path.join(CONFIG.stateDir, "checks");
  EVENTS_DIR_PATH = path.join(CONFIG.stateDir, "events");
  LIMIT_WAIT_PATH = path.join(CONFIG.stateDir, "limit-wait.json");

  await fs.mkdir(CONFIG.stateDir, { recursive: true });
  await fs.mkdir(CHECK_LOG_DIR_PATH, { recursive: true });
  await fs.mkdir(EVENTS_DIR_PATH, { recursive: true });
  const state = await loadState();
  // Older runners can stop immediately after queuing a repair, before
  // recording a baseline. Only capture HEAD when the repair hasn't started.
  if (state.pendingVerification && !state.repairBase && !state.activeTurn &&
      state.activePhase === CONFIG.phases[0].name && !state.phaseAttempted &&
      !state.lastTestStatus && (await getGitStatus(CONFIG.workdir)).clean) {
    state.repairBase = (await runGitCommand(["rev-parse", "HEAD"], CONFIG.workdir)).output.trim();
  }
  const startupAgentProfile = resolvePhaseAgentProfile(resolveActivePhase(state));
  const persistedLimitResume = await handlePersistedProviderLimitWait(
    state,
    startupAgentProfile.provider,
  );
  const startingFreshRun =
    !state.threadId &&
    state.turnsCompleted === 0 &&
    state.lastExitCode == null &&
    state.lastTestStatus == null;

  if (startingFreshRun) {
    if (CONFIG.useExistingWorkdir) {
      await assertDirectoryExists(CONFIG.workdir);
      log(`Using existing repository at ${CONFIG.workdir}`);
    } else {
      await initializeRunRepository({
        workdir: CONFIG.workdir,
        branchName: CONFIG.runName,
      });
    }
  } else {
    await assertDirectoryExists(CONFIG.workdir);
  }
  TEST_STAGE_NAMES = await discoverStageNames(CONFIG.workdir, CONFIG.extraStages);
  if (TEST_STAGE_NAMES.length > 0) {
    log(`Discovered test stages: ${TEST_STAGE_NAMES.join(", ")}`);
  }
  AUTO_TEST_SUBSETS = await discoverAutoTestSubsets(CONFIG.workdir);
  if (AUTO_TEST_SUBSETS.size > 0) {
    log(`Discovered auto test subsets: ${formatAutoTestSubsetSummary(AUTO_TEST_SUBSETS)}`);
  }
  STAGE_COUNT_HINTS = await loadStageCountHints(state);

  log(
    `Config: provider=${CONFIG.provider} model=${CONFIG.model} reasoning=${CONFIG.reasoningEffort} ` +
      `driver=${CONFIG.driverMode} ` +
      `workdir=${CONFIG.workdir} branch=${CONFIG.runName} ` +
      `autoTestSubsetThreshold=${CONFIG.autoTestSubsetThreshold} ` +
      `autoTestSubsetTargetFiles=${CONFIG.autoTestSubsetTargetFiles} ` +
      `loopGoals=${CONFIG.loopGoalsEnabled ? "on" : "off"} ` +
      `claudeGoalCompaction=${CONFIG.claudeCompactOnIncompleteGoal ? "on" : "off"} ` +
      `freshThreadPerTurn=${CONFIG.freshThreadPerTurn ? "on" : "off"} ` +
      `safetyStopRecovery=${CONFIG.recoverOnSafetyStop ? "on" : "off"} ` +
      `autoCommitOnPassingChecks=${CONFIG.autoCommitOnPassingChecks ? "on" : "off"} ` +
      `phases=${CONFIG.phases.map((phase) => {
        const agent = resolvePhaseAgentProfile(phase);
        return `${phase.name}:${agent.provider}/${agent.model}/${agent.reasoningEffort}`;
      }).join(",")}`,
  );
  if (CONFIG.resourceLimits?.enabled) {
    const active = resourceLimitsEnabled();
    log(
      `Resource limits: ${active ? "active" : "requested but unavailable (running unbounded)"} ` +
        `(memoryMax=${CONFIG.resourceLimits.memoryMax}, ` +
          (CONFIG.resourceLimits.cpuQuota ? `cpuQuota=${CONFIG.resourceLimits.cpuQuota}, ` : "") +
        `oomGroup=${CONFIG.resourceLimits.oomGroup ? "on" : "off"}, ` +
        `cleanupTimeout=${CONFIG.resourceLimits.cleanupTimeoutSec}s)`,
    );
  } else {
    log("Resource limits: disabled");
  }
  const configuredThreadId = process.env.RALPH_THREAD_ID ?? null;
  // --continue resumes the most recent provider thread for the next turn only;
  // afterwards the configured freshThreadPerTurn behavior applies again.
  const requestedContinueThreadId = process.env.RALPH_CONTINUE_THREAD_ID?.trim() || null;
  let continueThreadId = requestedContinueThreadId ?? persistedLimitResume?.threadId ?? null;
  if (requestedContinueThreadId && !configuredThreadId) {
    log(`Resuming selected thread ${requestedContinueThreadId} for the next turn`);
  }
  const authenticationFailure = interruptedCodexAuthentication(state);
  if (!configuredThreadId && !continueThreadId && authenticationFailure && startupAgentProfile.provider === "codex") {
    continueThreadId = authenticationFailure.threadId;
    log(`Resuming credential-interrupted Codex turn ${state.activeTurn.turnNumber}; keeping its goal and accounting.`);
  }
  const resumeAgyGoal = CONFIG.loopGoalsEnabled && startupAgentProfile.provider === "agy" &&
    sameAgentProfile(state.activeTurn?.agent, startupAgentProfile) &&
    state.activeTurn.turnNumber === (state.turnsCompleted ?? 0) + 1 &&
    !["safety_stop", "codex_safety_stop"].includes(state.activeTurn.errorKind);
  if (resumeAgyGoal && !configuredThreadId && !continueThreadId) {
    continueThreadId = state.threadId;
    log(`Returning unfinished Antigravity CLI turn ${state.activeTurn.turnNumber} to native goal mode.`);
  }
  if (process.argv.includes("--continue") && !configuredThreadId && !continueThreadId) {
    continueThreadId = state.threadId ?? (await findLatestEventLogThreadId());
    if (continueThreadId) {
      log(`--continue: resuming last thread ${continueThreadId} for the next turn`);
    } else {
      log("--continue: no previous thread id found; starting fresh");
    }
  }
  const reuseLastChecksRequested =
    Boolean(persistedLimitResume) ||
    Boolean(authenticationFailure) ||
    process.argv.includes("--reuse-last-checks") ||
    process.argv.includes("--skip-checks") ||
    parseBoolean(process.env.RALPH_REUSE_LAST_CHECKS, false);
  if (process.argv.includes("--skip-checks") && !process.argv.includes("--reuse-last-checks")) {
    log("--skip-checks: using --reuse-last-checks behavior");
  }
  let activeThreadId = configuredThreadId ?? continueThreadId ?? state.threadId ?? null;
  let activeThreadProfile = normalizeAgentProfileState(state.threadAgent);
  let backend = null;
  let thread = null;

  // With --continue, the resumed attempt re-enters the interrupted turn, so
  // keep the state's completed-turn count instead of bumping past the partial
  // turn already present in the event log.
  let turnNumber = persistedLimitResume || continueThreadId || resumeAgyGoal
    ? persistedLimitResume?.turnNumber
      ? persistedLimitResume.turnNumber - 1
      : state.turnsCompleted ?? 0
    : await reconcileTurnsCompletedWithEventLog(state);
  let phaseCheckReuse = null;
  let reuseLastChecksForNextTurn = reuseLastChecksRequested;
  let pendingRecoveryNote = null;
  let consecutiveOomRecoveries = 0;
  let safetyStopRecovery = null;
  let consecutiveSafetyStopRecoveries = 0;
  // Prevent a stop from writing a second check record for an accepted turn.
  let checkedTurnNumber = null;
  turnLoop:
  while (turnNumber <= CONFIG.maxTurns) {
    if (isCompletedRunState(state)) {
      log("Run state is already complete; exiting.");
      await consumeStopAfterTurnRequest();
      return;
    }
    if (isStopAfterStageReached(state)) {
      log(`Configured stopAfterStage=${CONFIG.stopAfterStage} is already complete; exiting before ${state.activeStage}.`);
      await consumeStopAfterTurnRequest();
      return;
    }
    const phase = resolveActivePhase(state);
    const agentProfile = resolvePhaseAgentProfile(phase);
    const threadOptions = buildThreadOptions(agentProfile);
    const providerLabel = formatProviderLabel(agentProfile.provider);
    if (activeThreadId && activeThreadProfile &&
        !sameAgentProfile(activeThreadProfile, agentProfile)) {
      log(
        `Agent profile changed from ${activeThreadProfile.provider}/${activeThreadProfile.model}/` +
          `${activeThreadProfile.reasoningEffort ?? "default"} to ` +
          `${agentProfile.provider}/${agentProfile.model}/${agentProfile.reasoningEffort ?? "default"}; ` +
          `starting a fresh ${providerLabel} thread.`,
      );
      activeThreadId = null;
      activeThreadProfile = null;
      thread = null;
      backend = null;
      continueThreadId = null;
    }
    const activeSafetyStopRecovery = safetyStopRecovery && safetyStopRecovery.phaseName === phase.name
      ? safetyStopRecovery
      : null;
    const retryStorage = isRustGMRun() &&
      (state.activeTurn?.storageBlocked || state.lastExitCode === 75);
    const interruptedChecks = !retryStorage && activeSafetyStopRecovery?.checks
      ? await reuseInterruptedFailure(activeSafetyStopRecovery.checks, state, phase)
      : null;
    const phaseStatus = interruptedChecks ?? (reuseLastChecksForNextTurn && !retryStorage
      ? await reuseLatestPhaseChecksFromEventLog({ state, phase, threadId: activeThreadId,
        resumeTurnNumber: authenticationFailure ? state.activeTurn?.turnNumber : null })
      : await runPhaseChecks(state, phase, phaseCheckReuse));
    reuseLastChecksForNextTurn = false;
    phaseCheckReuse = null;
    const testStatus = phaseStatus.testStatus;
    // A refused check has no score. Preserve the current checkpoint, progress
    // baseline and verification target until the same checks can actually run.
    const storageBlocked = phaseStatus.storageBlocked;
    const baselineForNextCheck = storageBlocked ? state.lastTestStatus : testStatus;
    const previousPendingCheckpoint = state.pendingCheckpoint;
    const pendingCheckpoint = storageBlocked ? previousPendingCheckpoint : updatePendingCheckpoint({
      pendingCheckpoint: previousPendingCheckpoint,
      phase: phase.name,
      stage: phaseStatus.stage,
      subset: phaseStatus.subset,
      checkpointEnabled: phase.checkpointOnRequiredChecks,
      phaseAttempted: state.phaseAttempted === true || Boolean(activeSafetyStopRecovery),
      primaryPassed: phasePrimaryCheckPassed(phaseStatus),
      baselineTestStatus: state.lastTestStatus,
      currentTestStatus: testStatus,
      turnNumber,
    });
    if (pendingCheckpointStateChanged(previousPendingCheckpoint, pendingCheckpoint)) {
      logPendingCheckpointChange(previousPendingCheckpoint, pendingCheckpoint);
    }
    state.pendingCheckpoint = pendingCheckpoint;
    phaseStatus.pendingCheckpoint = pendingCheckpoint;
    if (state.pendingVerification) {
      phaseStatus.repairFor = state.pendingVerification;
      phaseStatus.repairBase = state.repairBase;
    }
    phaseStatus.checkpointReview = checkpointReviewStateForTarget(state.checkpointReview, {
      phase: phase.name,
      stage: phaseStatus.stage,
      subset: phaseStatus.subset,
    }) ?? (phase.checkpointOnly
      ? normalizeCheckpointReviewState(state.checkpointReview)
      : null);
    if (phaseStatus.checksReusedFrom) {
      await appendRalphEventRecord(
        buildRalphPhaseStatusEventRecord({
          phaseStatus,
          agentProfile,
          threadId: activeThreadId ?? state.threadId ?? null,
          turnNumber: turnNumber + 1,
          action: "checks-reused",
        }),
      );
    }
    let gitStatus = await getGitStatus(CONFIG.workdir);
    if (!activeSafetyStopRecovery && phaseStatus.allRequiredPassed && !gitStatus.clean && CONFIG.autoCommitOnPassingChecks) {
      gitStatus = await autoCommitPassingChanges({ phase, phaseStatus, gitStatus });
    }
    const activeStageForTurn = getStateActiveStageAfterTest(testStatus);
    const activeSubsetForTurn = getStateActiveSubsetAfterTest(testStatus, state);
    const computedCleanupOnlyTurn = Boolean(storageBlocked) || (phaseStatus.allRequiredPassed && !gitStatus.clean);
    const resumedTurnContext = resumeAgyGoal && state.activeTurn?.turnNumber === turnNumber + 1 &&
      state.activeTurn.phase === phase.name
      ? state.activeTurn
      : continueThreadId
        ? getMatchingActiveTurnContext(state, {
          turnNumber: turnNumber + 1,
          phase,
          stage: activeStageForTurn,
          subset: activeSubsetForTurn,
        })
        : null;
    const cleanupOnlyTurn = resumedTurnContext?.cleanupOnly ??
      (activeSafetyStopRecovery && !activeSafetyStopRecovery.cleanupOnly ? false : computedCleanupOnlyTurn);
    if (resumedTurnContext && resumedTurnContext.cleanupOnly !== computedCleanupOnlyTurn) {
      log(
        `${resumeAgyGoal ? "Antigravity CLI recovery" : "--continue"}: preserving original turn ${turnNumber + 1} start classification ` +
          `(cleanupOnly=${resumedTurnContext.cleanupOnly ? "true" : "false"}, ` +
          `startedClean=${resumedTurnContext.startedClean ? "true" : "false"}) ` +
          `despite current worktree cleanupOnly=${computedCleanupOnlyTurn ? "true" : "false"}.`,
      );
    } else if (activeSafetyStopRecovery && !activeSafetyStopRecovery.cleanupOnly && computedCleanupOnlyTurn) {
      log(
        `Safety-stop recovery: starting turn ${turnNumber + 1} as a normal ${phase.name} turn ` +
          `despite uncommitted worktree changes from stopped turn ${activeSafetyStopRecovery.previousTurnNumber}.`,
      );
    }
    // Passing checks cannot finish an interrupted model handoff. An explicit
    // continuation (including credential recovery) must return to the worker.
    const shouldRunRequiredPhaseTurn = (phaseStatus.allRequiredPassed && Boolean(resumedTurnContext)) ||
      shouldRunPhaseTurn({ phase, phaseStatus, gitStatus, state });
    log(`Phase check status: ${formatPhaseCheckResults(phaseStatus)}`);
    log(`Primary test status: ${formatTestStatusSummary(testStatus)}`);
    if (testStatus.stages.length > 0) {
      log(`Stage breakdown: ${formatStageBreakdown(testStatus)}`);
    }
    if (!gitStatus.clean) {
      log(`Git status: ${previewText(gitStatus.output)}`);
    }

    // A full verification can uncover a prerequisite that was deliberately
    // deferred during implementation, or changed in an assignments release.
    // Only switch at a clean boundary. Keep the failed verification in the log
    // and give the repair its own progress baseline and checkpoint history.
    const repairStage = normalizeStageName(testStatus.failingStage);
    if (!storageBlocked && phase.repairEarlierStages && !isSliceDriverMode() && !resumedTurnContext &&
        !activeSafetyStopRecovery && gitStatus.clean && repairStage &&
        TEST_STAGE_NAMES.includes(repairStage) &&
        stageNumber(repairStage) < stageNumber(phaseStatus.stage) &&
        phaseStatus.failedRequiredChecks.length === 1 &&
        phaseStatus.failedRequiredChecks[0] === phaseStatus.primaryCheck) {
      await appendRalphEventRecord(buildRalphPhaseStatusEventRecord({
        phaseStatus, agentProfile, threadId: activeThreadId ?? state.threadId ?? null,
        turnNumber, action: "repair-required",
      }));
      Object.assign(state, {
        pendingVerification: phaseStatus.stage,
        repairBase: (await runGitCommand(["rev-parse", "HEAD"], CONFIG.workdir)).output.trim(),
        activeStage: repairStage, activePhase: CONFIG.phases[0].name,
        activeSubset: null, activeTurn: null, phaseAttempted: false, pendingCheckpoint: null,
        checkpointReview: null, lastTestStatus: null, lastExitCode: 1, turnsCompleted: turnNumber,
        updatedAt: new Date().toISOString(),
      });
      await saveState(state);
      log(`Repairing ${repairStage} before repeating ${phase.name} for ${state.pendingVerification}.`);
      if (await consumeStopAfterTurnRequest()) return;
      continue;
    }

    if (
      phaseStatus.allRequiredPassed &&
      gitStatus.clean &&
      !shouldRunRequiredPhaseTurn
    ) {
      safetyStopRecovery = null;
      consecutiveSafetyStopRecoveries = 0;
      const threadId = activeThreadId ?? state.threadId ?? null;
      await appendRalphEventRecord(
        buildRalphPhaseStatusEventRecord({
          phaseStatus,
          agentProfile,
          threadId,
          turnNumber,
          action: "checked",
        }),
      );
      checkedTurnNumber = turnNumber;
      await appendRalphEventRecord(
        buildRalphTestStatusEventRecord({
          testStatus,
          threadId,
          turnNumber,
        }),
      );
      await completeLoopGoalIfPresent(threadId, testStatus, turnNumber, agentProfile);
      if (phase.checkpointOnRequiredChecks && !phasePrimaryCheckPassed(phaseStatus)) {
        const checkpointReview = recordAcceptedCheckpoint({
          checkpointReview: state.checkpointReview,
          phase: phase.name,
          stage: normalizeStageName(testStatus.targetStage) ?? getStateActiveStageAfterTest(testStatus),
          subset: getStateActiveSubsetAfterTest(testStatus, state),
          turnNumber,
        });
        state.checkpointReview = checkpointReview;
        const checkpointPhase = getPhaseByName(resolveCheckpointPhaseName(
          phase,
          normalizeStageName(testStatus.targetStage) ?? getStateActiveStageAfterTest(testStatus),
        ));
        const reviewDue = checkpointPhase &&
          checkpointReviewDue(checkpointReview, phase.checkpointPhaseEvery);
        if (reviewDue && phaseAppliesToCurrentTarget(checkpointPhase, {
          activeStage: normalizeStageName(testStatus.targetStage) ?? getStateActiveStageAfterTest(testStatus),
          activeSubset: getStateActiveSubsetAfterTest(testStatus, state),
          lastTestStatus: testStatus,
        })) {
          phaseCheckReuse = buildPhaseCheckReuse(phaseStatus, checkpointPhase);
          await saveState({
            pendingVerification: state.pendingVerification,
            repairBase: state.repairBase,
            threadId,
            threadAgent: activeThreadProfile,
            eventLogPath: buildEventLogPath(threadId),
            turnsCompleted: turnNumber,
            lastExitCode: 0,
            lastTestStatus: testStatus,
            activeStage: normalizeStageName(testStatus.targetStage) ?? getStateActiveStageAfterTest(testStatus),
            activeSubset: getStateActiveSubsetAfterTest(testStatus, state),
            activePhase: checkpointPhase.name,
            phaseAttempted: false,
            pendingCheckpoint: null,
            checkpointReview,
            updatedAt: new Date().toISOString(),
          });
          state.threadId = threadId;
          state.threadAgent = activeThreadProfile;
          state.lastExitCode = 0;
          state.lastTestStatus = testStatus;
          state.activeStage = normalizeStageName(testStatus.targetStage) ?? getStateActiveStageAfterTest(testStatus);
          state.activeSubset = getStateActiveSubsetAfterTest(testStatus, state);
          state.activePhase = checkpointPhase.name;
          state.phaseAttempted = false;
          state.pendingCheckpoint = null;
          state.checkpointReview = checkpointReview;
          log(
            `Phase ${phase.name} checkpoint accepted for ${formatTargetLabel(state.activeStage, state.activeSubset)}; ` +
              `${checkpointReview.acceptedSinceReview}/${phase.checkpointPhaseEvery} checkpoints accepted since review; ` +
              `advancing to checkpoint phase ${checkpointPhase.name}.`,
          );
          continue;
        }
        await saveState({
          pendingVerification: state.pendingVerification,
          repairBase: state.repairBase,
          threadId,
          threadAgent: activeThreadProfile,
          eventLogPath: buildEventLogPath(threadId),
          turnsCompleted: turnNumber,
          lastExitCode: 0,
          lastTestStatus: testStatus,
          activeStage: normalizeStageName(testStatus.targetStage) ?? getStateActiveStageAfterTest(testStatus),
          activeSubset: getStateActiveSubsetAfterTest(testStatus, state),
          activePhase: phase.name,
          phaseAttempted: false,
          pendingCheckpoint: null,
          checkpointReview,
          updatedAt: new Date().toISOString(),
        });
        state.threadId = threadId;
        state.threadAgent = activeThreadProfile;
        state.lastExitCode = 0;
        state.lastTestStatus = testStatus;
        state.activeStage = normalizeStageName(testStatus.targetStage) ?? getStateActiveStageAfterTest(testStatus);
        state.activeSubset = getStateActiveSubsetAfterTest(testStatus, state);
        state.activePhase = phase.name;
        state.phaseAttempted = false;
        state.pendingCheckpoint = null;
        state.checkpointReview = checkpointReview;
        log(
          `Phase ${phase.name} checkpoint accepted for ${formatTargetLabel(state.activeStage, state.activeSubset)}; ` +
            `${checkpointReview.acceptedSinceReview}/${phase.checkpointPhaseEvery} checkpoints accepted since review; ` +
            "full primary check is still incomplete, so the next turn will continue the same target.",
        );
        continue;
      }
      const returnPhase = getPhaseByName(phase.returnPhaseOnIncompletePrimary);
      if (returnPhase && !phasePrimaryCheckPassed(phaseStatus)) {
        const checkpointReview = markCheckpointReviewed(state.checkpointReview);
        await saveState({
          pendingVerification: state.pendingVerification,
          repairBase: state.repairBase,
          threadId,
          threadAgent: activeThreadProfile,
          eventLogPath: buildEventLogPath(threadId),
          turnsCompleted: turnNumber,
          lastExitCode: 0,
          lastTestStatus: testStatus,
          activeStage: getStateActiveStageAfterTest(testStatus),
          activeSubset: getStateActiveSubsetAfterTest(testStatus, state),
          activePhase: returnPhase.name,
          phaseAttempted: false,
          pendingCheckpoint: null,
          checkpointReview,
          updatedAt: new Date().toISOString(),
        });
        state.threadId = threadId;
        state.threadAgent = activeThreadProfile;
        state.lastExitCode = 0;
        state.lastTestStatus = testStatus;
        state.activeStage = getStateActiveStageAfterTest(testStatus);
        state.activeSubset = getStateActiveSubsetAfterTest(testStatus, state);
        state.activePhase = returnPhase.name;
        state.phaseAttempted = false;
        state.pendingCheckpoint = null;
        state.checkpointReview = checkpointReview;
        log(
          `Phase ${phase.name} completed for partial ${formatTargetLabel(state.activeStage, state.activeSubset)}; ` +
            `returning to phase ${returnPhase.name}.`,
        );
        continue;
      }
      const nextPhase = getNextPhase(phase, state);
      if (nextPhase) {
        if (nextPhase.repairEarlierStages && state.pendingVerification) {
          const target = state.pendingVerification;
          if (!TEST_STAGE_NAMES.includes(target) || stageNumber(target) <= stageNumber(phaseStatus.stage)) {
            throw new Error(`Cannot resume verification of ${target} after repairing ${phaseStatus.stage}`);
          }
          Object.assign(state, {
            pendingVerification: null, repairBase: null, activeStage: target, activePhase: nextPhase.name,
            activeSubset: null, activeTurn: null, phaseAttempted: false, pendingCheckpoint: null,
            checkpointReview: null, lastTestStatus: testStatus, lastExitCode: 0, turnsCompleted: turnNumber,
            updatedAt: new Date().toISOString(),
          });
          await saveState(state);
          log(`Repaired ${phaseStatus.stage}. Resuming ${nextPhase.name} for ${target}.`);
          continue;
        }
        phaseCheckReuse = buildPhaseCheckReuse(phaseStatus, nextPhase);
        await saveState({
          pendingVerification: state.pendingVerification,
          repairBase: state.repairBase,
          threadId,
          threadAgent: activeThreadProfile,
          eventLogPath: buildEventLogPath(threadId),
          turnsCompleted: turnNumber,
          lastExitCode: 0,
          lastTestStatus: testStatus,
          activeStage: getStateActiveStageAfterTest(testStatus),
          activeSubset: getStateActiveSubsetAfterTest(testStatus, state),
          activePhase: nextPhase.name,
          phaseAttempted: false,
          pendingCheckpoint: null,
          checkpointReview: null,
          updatedAt: new Date().toISOString(),
        });
        state.threadId = threadId;
        state.threadAgent = activeThreadProfile;
        state.lastExitCode = 0;
        state.lastTestStatus = testStatus;
        state.activeStage = getStateActiveStageAfterTest(testStatus);
        state.activeSubset = getStateActiveSubsetAfterTest(testStatus, state);
        state.activePhase = nextPhase.name;
        state.phaseAttempted = false;
        state.pendingCheckpoint = null;
        state.checkpointReview = null;
        log(`Phase ${phase.name} completed. Advancing to phase ${nextPhase.name}.`);
        continue;
      }

      const nextTarget = getNextTargetAfterCompletedPhase(state, testStatus);
      if (nextTarget) {
        const completedStage = normalizeStageName(state.activeStage) ??
          normalizeStageName(testStatus.targetStage);
        const stopAfterThisStage = CONFIG.stopAfterStage === completedStage &&
          nextTarget.stage !== completedStage;
        const firstPhase = CONFIG.phases[0];
        await saveState({
          pendingVerification: state.pendingVerification,
          repairBase: state.repairBase,
          threadId,
          threadAgent: activeThreadProfile,
          eventLogPath: buildEventLogPath(threadId),
          turnsCompleted: turnNumber,
          lastExitCode: 0,
          lastTestStatus: testStatus,
          activeStage: nextTarget.stage,
          activeSubset: nextTarget.subset,
          activePhase: firstPhase.name,
          phaseAttempted: false,
          pendingCheckpoint: null,
          checkpointReview: null,
          updatedAt: new Date().toISOString(),
        });
        state.threadId = threadId;
        state.threadAgent = activeThreadProfile;
        state.lastExitCode = 0;
        state.lastTestStatus = testStatus;
        state.activeStage = nextTarget.stage;
        state.activeSubset = nextTarget.subset;
        state.activePhase = firstPhase.name;
        state.phaseAttempted = false;
        state.pendingCheckpoint = null;
        state.checkpointReview = null;
        log(
          `Phase ${phase.name} completed for ${formatTargetLabel(testStatus.targetStage, testStatus.targetSubset)}. ` +
            `Advancing to ${formatTargetLabel(nextTarget.stage, nextTarget.subset)}.`,
        );
        if (stopAfterThisStage) {
          await consumeStopAfterTurnRequest();
          log(`Configured stopAfterStage=${completedStage} reached after phase ${phase.name}; ` +
            `exiting before ${formatTargetLabel(nextTarget.stage, nextTarget.subset)}.`);
          return;
        }
        continue;
      }

      await saveState({
        pendingVerification: state.pendingVerification,
        repairBase: state.repairBase,
        threadId,
        threadAgent: activeThreadProfile,
        eventLogPath: buildEventLogPath(threadId),
        turnsCompleted: turnNumber,
        lastExitCode: 0,
        lastTestStatus: testStatus,
        activeStage: null,
        activeSubset: null,
        activePhase: null,
        phaseAttempted: false,
        pendingCheckpoint: null,
        checkpointReview: null,
        updatedAt: new Date().toISOString(),
      });
      state.threadId = threadId;
      state.threadAgent = activeThreadProfile;
      state.lastExitCode = 0;
      state.lastTestStatus = testStatus;
      state.activeStage = null;
      state.activeSubset = null;
      state.activePhase = null;
      state.phaseAttempted = false;
      state.pendingCheckpoint = null;
      state.checkpointReview = null;
      state.turnsCompleted = turnNumber;
      log(`All required checks passed for final phase ${phase.name}. Exiting.`);
      await consumeStopAfterTurnRequest();
      return;
    }

    // The checks above verify the previous turn. Stop only after they and any
    // resulting checkpoint or phase advancement have been recorded.
    if (await consumeStopAfterTurnRequest()) {
      const threadId = activeThreadId ?? state.threadId ?? null;
      if (turnNumber > 0 && checkedTurnNumber !== turnNumber) {
        await appendRalphEventRecord(
          buildRalphPhaseStatusEventRecord({
            phaseStatus,
            agentProfile,
            threadId,
            turnNumber,
            action: "stop-checked",
          }),
        );
        await appendRalphEventRecord(buildRalphTestStatusEventRecord({ testStatus, threadId, turnNumber }));
      }
      state.lastTestStatus = baselineForNextCheck;
      state.lastExitCode = phaseStatus.allRequiredPassed
        ? 0 : phaseStatus.failedRequiredChecks[0]?.exitCode ?? testStatus.exitCode;
      state.activeStage = activeStageForTurn;
      state.activeSubset = activeSubsetForTurn;
      await saveState({ ...state, updatedAt: new Date().toISOString() });
      const next = `${phase.name} ${normalizeStageName(testStatus?.targetStage) ?? ""}`.trim();
      log(
        `Found stop-after-turn file; ` +
          (checkedTurnNumber === turnNumber
            ? `turn ${turnNumber} met its exit criteria and is recorded; next would be ${next}`
            : `turn ${turnNumber} verified: ${next} required checks still incomplete`) +
          `. Exiting before turn ${turnNumber + 1}.`,
      );
      return;
    }

    // The last allowed turn also needs its post-turn checks. Once those have
    // run, do not start an additional provider turn merely to reach the limit.
    if (turnNumber >= CONFIG.maxTurns) break;

    if (shouldRunRequiredPhaseTurn) {
      log(
        `Required checks pass; handing control to ${providerLabel} for phase ${phase.name} ` +
          `(turn ${turnNumber + 1}/${CONFIG.maxTurns}).`,
      );
    } else {
      log(
        `Required phase checks are not complete. Handing control back to ${providerLabel} ` +
          `(turn ${turnNumber + 1}/${CONFIG.maxTurns}).`,
      );
    }

    PROMPT_PARTIALS = await loadPromptPartials();
    const freshThreadForTurn = Boolean(activeSafetyStopRecovery) ||
      (CONFIG.freshThreadPerTurn && !configuredThreadId && !continueThreadId);
    safetyStopRecovery = null;
    if (freshThreadForTurn) {
      if (activeThreadId) {
        log(`Starting a fresh ${providerLabel} thread for this turn; previous thread was ${activeThreadId}`);
      }
      activeThreadId = null;
      activeThreadProfile = null;
      thread = null;
    }
    const hadExistingThread = Boolean(activeThreadId);
    const recovery = resumedTurnContext ? resumedTurnContext.storageBlocked : storageBlocked;
    const storage = isRustGMRun() ? await rustGMStorageInstructions(recovery) : "";
    const basePrompt = recovery
      ? storageRecoveryTask(recovery, phaseStatus)
      : cleanupOnlyTurn
        ? buildCleanWorktreePrompt(gitStatus, testStatus, turnNumber + 1, phase, phaseStatus)
        : turnNumber === 0 && !hadExistingThread
          ? buildInitialPrompt(testStatus, gitStatus, turnNumber + 1, phase, phaseStatus)
          : buildContinuePrompt(testStatus, gitStatus, turnNumber + 1, phase, phaseStatus);
    const privateStorage = PRIVATE_WRITE_LAYOUT ?
      `Storage: checkout and scratch share ${PRIVATE_WRITE_LAYOUT.root}` +
      (CONFIG.sessionIsolation.privateWriteMaxBytes != null
        ? ` (capacity ceiling ${CONFIG.sessionIsolation.privateWriteMaxBytes} bytes). ` : ". ") +
      "Temporary files and caches use the same budget; /tmp persists between turns. " +
      "$RALPH_ARTIFACT_DIR is writable. " +
      "Ralph state is read-only." : "";
    const prompt = [basePrompt, storage, privateStorage].filter(Boolean).join("\n\n");

    let loopGoalEventRecord = null;
    if (CONFIG.loopGoalsEnabled) {
      const preparedGoal = await prepareLoopGoalForTurn({
        storage,
        recovery,
        threadId: activeThreadId,
        testStatus,
        gitStatus,
        phase,
        phaseStatus,
        turnNumber: turnNumber + 1,
        agentProfile,
        preserveExistingGoal: Boolean(continueThreadId && resumedTurnContext),
      });
      activeThreadId = preparedGoal.threadId;
      if (activeThreadId) {
        activeThreadProfile = agentProfile;
      }
      state.threadId = activeThreadId;
      loopGoalEventRecord = buildRalphGoalEventRecord({
        action: preparedGoal.preserved ? "resume" : "set",
        goal: preparedGoal.goal,
        threadId: activeThreadId,
        turnNumber: turnNumber + 1,
      });
    }

    const preTurnState = {
      pendingVerification: state.pendingVerification,
      repairBase: state.repairBase,
      threadId: activeThreadId,
      threadAgent: activeThreadProfile,
      eventLogPath: buildEventLogPath(activeThreadId),
      turnsCompleted: turnNumber,
      lastExitCode: phaseStatus.allRequiredPassed ? 0 : phaseStatus.failedRequiredChecks[0]?.exitCode ?? testStatus.exitCode,
      lastTestStatus: baselineForNextCheck,
      activeStage: activeStageForTurn,
      activeSubset: activeSubsetForTurn,
      activePhase: phase.name,
      phaseAttempted: state.phaseAttempted === true,
      pendingCheckpoint: state.pendingCheckpoint,
      checkpointReview: state.checkpointReview,
      activeTurn: resumedTurnContext ?? {
        turnNumber: turnNumber + 1,
        phase: phase.name,
        stage: activeStageForTurn,
        subset: activeSubsetForTurn,
        startedClean: gitStatus.clean,
        cleanupOnly: cleanupOnlyTurn,
        ...(storageBlocked ? { storageBlocked } : {}),
        agent: agentProfile,
      },
      updatedAt: new Date().toISOString(),
    };
    await saveState(preTurnState);
    Object.assign(state, preTurnState);

    if (!thread) {
      backend = createAgentBackend(agentProfile.provider);
      thread = activeThreadId
        ? backend.resumeThread(activeThreadId, threadOptions)
        : backend.startThread(threadOptions);
      activeThreadProfile = agentProfile;
      if (activeThreadId) {
        log(`Resuming ${providerLabel} thread ${activeThreadId}`);
      } else {
        log(`Starting a new ${providerLabel} thread`);
      }
    }

    const loopGoal = loopGoalEventRecord?.event?.goal ?? null;
    let turnPrompt = attachPortableGoalPrompt(prompt, loopGoal, agentProfile);
    if (pendingRecoveryNote) {
      turnPrompt = `${pendingRecoveryNote}\n\n${turnPrompt}`;
      pendingRecoveryNote = null;
    }
    log(`Ralph prompt: ${previewText(turnPrompt)}`);
    // Only keep a failed primary test as context for an interrupted handoff.
    // Never carry a pass, a storage refusal or a manually replayed grade forward.
    const checkedHead = CONFIG.recoverOnSafetyStop && gitStatus.clean && !storageBlocked &&
      (!phaseStatus.checksReusedFrom || interruptedChecks) &&
      phaseStatus.primaryCheck?.kind === "test" && phaseStatus.primaryCheck.exitCode === 1 &&
      phaseStatus.failedRequiredChecks.includes(phaseStatus.primaryCheck)
      ? await cleanWorktreeHead() : null;
    let turnStartRecord;
    let turn;
    let transientRetryAttempts = 0;
    let providerLimitRetryAttempts = 0;
    let sigtermRecoveryAttempts = 0;
    let codexIncompleteTaskRetryAttempts = 0;
    while (true) {
      state.activeTurn = {
        ...state.activeTurn,
        status: "running",
        startedAt: new Date().toISOString(),
        endedAt: null,
        error: null,
        errorKind: null,
      };
      await saveState({ ...state, updatedAt: state.activeTurn.startedAt });
      try {
        const { events } = await thread.runStreamed(turnPrompt, {
          goal: loopGoal,
          continueSession: Boolean(continueThreadId),
          turnNumber: turnNumber + 1,
        });
        turnStartRecord = buildRalphPhaseStatusEventRecord({
          phaseStatus,
          agentProfile,
          threadId: thread.id ?? activeThreadId,
          turnNumber: turnNumber + 1,
          action: "turn-start",
        });
        turn = await collectStreamedTurn(events, {
          prompt: turnPrompt,
          preTurnEventRecords: [
            turnStartRecord,
            buildRalphTestStatusEventRecord({
              testStatus,
              threadId: thread.id ?? activeThreadId,
              turnNumber: turnNumber + 1,
            }),
            loopGoalEventRecord,
          ],
          threadId: thread.id ?? activeThreadId,
          turnNumber: turnNumber + 1,
          provider: agentProfile.provider,
        });
        if (requiresCodexGoalCompletion(loopGoal, agentProfile.provider)) {
          // The persistent host verifies completion before shutting down.
          // Recheck durable state before consuming the Ralph turn as well.
          const threadId = thread.id ?? turn.threadId ?? activeThreadId;
          const current = await withCodexAppServer((client) => client.request("thread/goal/get", { threadId }));
          assertCodexGoalComplete(current?.goal, threadId);
        }
        break;
      } catch (error) {
        // Close every failed attempt, including recoverable ones. Keep phase
        // and handoff context intact so --continue still resumes correctly.
        const failedAt = new Date().toISOString();
        const failedThreadId = error?.threadId ?? thread?.id ?? activeThreadId ?? null;
        state.threadId = failedThreadId;
        const safetyStop = isSafetyStop(error);
        const authenticationError = agentProfile.provider === "codex" && !safetyStop && isCodexAuthenticationError(error);
        const failureMessage = authenticationError
          ? `Codex authentication failed: ${formatErrorMessage(error)}`
          : formatErrorMessage(error);
        const errorKind = safetyStop ? "safety_stop" : null;
        state.activeTurn = {
          ...state.activeTurn, status: "failed", endedAt: failedAt, error: failureMessage, errorKind,
        };
        if (agentProfile.provider === "codex" && requiresCodexGoalCompletion(loopGoal, "codex") &&
            isCodexProviderInterruption(error)) {
          state.codexGoalInterruption = normalizeCodexProviderInterruption({
            threadId: failedThreadId, failedAt, error: {
              message: failureMessage, codexErrorInfo: error?.codexErrorInfo,
              codexUsageLimit: error?.codexUsageLimit,
            },
          });
        }
        await appendRalphEventRecord({
          recordedAt: failedAt,
          threadId: failedThreadId,
          turnNumber: turnNumber + 1,
          eventType: "ralph.turn-failed",
          event: {
            type: "ralph.turn-failed",
            sender: "ralph",
            startedAt: state.activeTurn.startedAt,
            error: { message: failureMessage, ...(errorKind ? { kind: errorKind } : {}) },
          },
        });
        await saveState({ ...state, updatedAt: failedAt });
        if (safetyStop) {
          const nextTurnNumber = turnNumber + 2;
          const recoveryLimitReached = CONFIG.safetyStopRecoveryMax != null &&
            consecutiveSafetyStopRecoveries >= CONFIG.safetyStopRecoveryMax;
          const maxTurnsReached = turnNumber + 1 >= CONFIG.maxTurns;
          if (!CONFIG.recoverOnSafetyStop || recoveryLimitReached || maxTurnsReached || shutdownInProgress) {
            const detail = recoveryLimitReached
              ? ` (reached safetyStopRecoveryMax=${CONFIG.safetyStopRecoveryMax})`
              : maxTurnsReached
                ? ` (reached maxTurns=${CONFIG.maxTurns})`
                : "";
            throw new Error(`${providerLabel} safety stop ended turn ${turnNumber + 1}${detail}: ${failureMessage}`);
          }
          consecutiveSafetyStopRecoveries += 1;
          const message = `Starting turn ${nextTurnNumber} with a fresh ${providerLabel} thread to continue work.`;
          log(`${providerLabel} safety stop interrupted turn ${turnNumber + 1}. ${message}`);
          await appendRalphEventRecord(buildRalphAgentRecoveryEventRecord({
            provider: agentProfile.provider,
            threadId: failedThreadId,
            turnNumber: turnNumber + 1,
            attempt: consecutiveSafetyStopRecoveries,
            reason: "safety_stop_recovery",
            message,
          }));
          safetyStopRecovery = {
            previousTurnNumber: turnNumber + 1,
            phaseName: phase.name,
            cleanupOnly: cleanupOnlyTurn,
            checks: checkedHead && turnStartRecord ? { head: checkedHead, record: turnStartRecord } : null,
          };
          turnNumber += 1;
          state.turnsCompleted = turnNumber;
          state.threadId = null;
          state.threadAgent = null;
          state.activeTurn = null;
          state.codexGoalInterruption = null;
          activeThreadId = null;
          activeThreadProfile = null;
          thread = null;
          backend = null;
          continueThreadId = null;
          await saveState({ ...state, updatedAt: new Date().toISOString() });
          continue turnLoop;
        }
        if (authenticationError) {
          // Codex can mark a native goal blocked on a terminal credential error.
          // Undo only that timestamp-matched infrastructure transition; exit
          // for login repair without consuming the turn or accepting its work.
          const failure = interruptedCodexAuthentication(state);
          if (failure && requiresCodexGoalCompletion(loopGoal, agentProfile.provider)) {
            try {
              await withCodexAppServer(client => readResumableCodexGoal(client, failedThreadId, {
                authenticationFailure: failure,
              }));
            } catch (recoveryError) {
              log(`Credential interruption saved; goal recovery will be retried on restart: ${formatErrorMessage(recoveryError)}`);
            }
          }
          throw new Error(`Codex authentication interrupted turn ${turnNumber + 1}: ${formatErrorMessage(error)}. ` +
            "Repair the default Codex login, then restart Ralph; the same turn and goal will resume.");
        }
        if (isCodexUsageLimitError(error, agentProfile.provider) && !shutdownInProgress) {
          providerLimitRetryAttempts += 1;
          const retryMax = codexLimitRetryMax();
          if (providerLimitRetryAttempts > retryMax) {
            throw new Error(
              `Codex usage limit persisted after ${retryMax} resume attempts: ` +
                formatErrorMessage(error),
            );
          }

          const retryThreadId = error?.threadId ?? thread?.id ?? activeThreadId ?? null;
          const limit = codexLimitWait(error);
          const pendingWait = await beginPersistedProviderLimitWait({
            provider: agentProfile.provider,
            threadId: retryThreadId,
            turnNumber: turnNumber + 1,
            waitMs: limit.waitMs,
            message: limit.message,
            attempt: providerLimitRetryAttempts,
            reason: "usage_limit",
          });
          log(
            `Codex usage limit hit during turn ${turnNumber + 1}: ${previewText(limit.message)}; ` +
              `waiting ${formatDurationForLog(limit.waitMs)} before resuming ` +
              `${retryThreadId ? `thread ${retryThreadId}` : "with a fresh thread"} ` +
              `(attempt ${providerLimitRetryAttempts}/${retryMax}).`,
          );
          await appendRalphEventRecord(buildRalphLimitWaitEventRecord({
            provider: agentProfile.provider,
            threadId: retryThreadId,
            turnNumber: turnNumber + 1,
            waitMs: limit.waitMs,
            resumeAt: pendingWait.resumeAt,
            message: limit.message,
            attempt: providerLimitRetryAttempts,
            reason: "usage_limit",
          }));
          await sleepMs(limit.waitMs);
          await finishPersistedProviderLimitWait(pendingWait);
          activeThreadId = retryThreadId;
          if (activeThreadId && requiresCodexGoalCompletion(loopGoal, agentProfile.provider)) {
            const resumed = await withCodexAppServer((client) =>
              readResumableCodexGoal(client, activeThreadId, { providerFailure: state.codexGoalInterruption }));
            if (resumed.reactivated) {
              log(`Reactivated usage-limited Codex goal for thread ${activeThreadId}`);
            }
          }
          thread = null;
          backend = createAgentBackend(agentProfile.provider);
          thread = activeThreadId
            ? backend.resumeThread(activeThreadId, threadOptions)
            : backend.startThread(threadOptions);
          if (activeThreadId) {
            turnPrompt =
              "Ralph paused this thread because the Codex usage limit was hit. " +
              "The limit window has passed; continue the active goal from where you left off.";
          }
          continue;
        }

        if (isRecoverableCodexIncompleteTask(error, agentProfile.provider) && !shutdownInProgress) {
          codexIncompleteTaskRetryAttempts += 1;
          const retryMax = codexIncompleteTaskRetryMax();
          if (codexIncompleteTaskRetryAttempts > retryMax) {
            throw new Error(
              `Codex ended an incomplete task more than ${retryMax} times during ` +
                `turn ${turnNumber + 1}; aborting. Last error: ${formatErrorMessage(error)}`,
            );
          }

          const retryThreadId = error?.threadId ?? thread?.id ?? activeThreadId ?? null;
          if (!retryThreadId) {
            throw new Error(
              `Codex ended an incomplete task during turn ${turnNumber + 1}, but no thread id ` +
                `was available to resume: ${formatErrorMessage(error)}`,
            );
          }
          log(
            `Codex task ended before the Ralph turn completed: ${formatErrorMessage(error)}. ` +
              `Resuming thread ${retryThreadId} without consuming the turn ` +
              `(recovery ${codexIncompleteTaskRetryAttempts}/${retryMax}).`,
          );
          await appendRalphEventRecord(buildRalphAgentRecoveryEventRecord({
            provider: agentProfile.provider,
            threadId: retryThreadId,
            turnNumber: turnNumber + 1,
            attempt: codexIncompleteTaskRetryAttempts,
            reason: "codex_incomplete_task",
            message: formatErrorMessage(error),
          }));
          activeThreadId = retryThreadId;
          thread = null;
          backend = createAgentBackend(agentProfile.provider);
          thread = backend.resumeThread(activeThreadId, threadOptions);
          turnPrompt = buildCodexIncompleteTaskContinuationPrompt();
          continue;
        }

        if (shouldRetryTransientProviderError(error, agentProfile.provider) && !shutdownInProgress) {
          transientRetryAttempts += 1;
          const retryMax = transientProviderRetryMax();
          if (transientRetryAttempts > retryMax) {
            throw new Error(
              `${providerLabel} transient provider error persisted after ${retryMax} retry attempts: ` +
                formatErrorMessage(error),
            );
          }

          const retryThreadId = error?.threadId ?? thread?.id ?? activeThreadId ?? null;
          const waitMs = transientProviderRetryWaitMs(transientRetryAttempts);
          log(
            `${providerLabel} transient provider error during turn ${turnNumber + 1}: ` +
              `${formatErrorMessage(error)}; waiting ${formatDurationForLog(waitMs)} before retry ` +
              `${transientRetryAttempts}/${retryMax}.`,
          );
          await appendRalphEventRecord(buildRalphLimitWaitEventRecord({
            provider: agentProfile.provider,
            threadId: retryThreadId,
            turnNumber: turnNumber + 1,
            waitMs,
            message: formatErrorMessage(error),
            attempt: transientRetryAttempts,
            reason: "provider_transient_error",
          }));
          await sleepMs(waitMs);
          const shouldStartFreshRetryThread =
            CONFIG.freshThreadPerTurn && !configuredThreadId && !continueThreadId &&
            !requiresCodexGoalCompletion(loopGoal, agentProfile.provider);
          activeThreadId = shouldStartFreshRetryThread ? null : retryThreadId;
          if (activeThreadId && requiresCodexGoalCompletion(loopGoal, agentProfile.provider)) {
            const resumed = await withCodexAppServer(client => readResumableCodexGoal(client, activeThreadId, {
              providerFailure: state.codexGoalInterruption,
            }));
            if (resumed.reactivated) log(`Reactivated provider-interrupted Codex goal for thread ${activeThreadId}`);
          }
          thread = null;
          backend = createAgentBackend(agentProfile.provider);
          thread = activeThreadId
            ? backend.resumeThread(activeThreadId, threadOptions)
            : backend.startThread(threadOptions);
          if (activeThreadId) {
            log(`Retrying ${providerLabel} thread ${activeThreadId}`);
          } else {
            log(`Retrying with a new ${providerLabel} thread`);
          }
          continue;
        }

        // An agent can accidentally terminate its own provider process with a
        // broad command such as `pkill -f`. Ralph's own SIGTERM handler sets
        // shutdownInProgress, so only an unexpected child SIGTERM reaches this
        // recovery path. Resume the provider session without consuming a turn.
        if (isRecoverableAgentSigterm(error) && !shutdownInProgress) {
          sigtermRecoveryAttempts += 1;
          if (sigtermRecoveryAttempts > sigtermRecoveryMax()) {
            throw new Error(
              `Agent exited from SIGTERM more than ${sigtermRecoveryMax()} times during ` +
                `turn ${turnNumber + 1}; aborting. Last error: ${formatErrorMessage(error)}`,
            );
          }

          const retryThreadId = error?.threadId ?? thread?.id ?? activeThreadId ?? null;
          log(
            `Agent process exited from SIGTERM during turn ${turnNumber + 1}: ` +
              `${formatErrorMessage(error)}. ` +
              `${retryThreadId ? `Resuming ${providerLabel} thread ${retryThreadId}` : `Starting a fresh ${providerLabel} thread`} ` +
              `without consuming the turn (recovery ${sigtermRecoveryAttempts}/${sigtermRecoveryMax()}).`,
          );
          await appendRalphEventRecord(buildRalphAgentRecoveryEventRecord({
            provider: agentProfile.provider,
            threadId: retryThreadId,
            turnNumber: turnNumber + 1,
            attempt: sigtermRecoveryAttempts,
            reason: "unexpected_sigterm",
            message: formatErrorMessage(error),
          }));
          activeThreadId = retryThreadId;
          thread = null;
          backend = createAgentBackend(agentProfile.provider);
          thread = activeThreadId
            ? backend.resumeThread(activeThreadId, threadOptions)
            : backend.startThread(threadOptions);
          turnPrompt = `${buildSigtermRecoveryNote()}\n\n${turnPrompt}`;
          continue;
        }

        // A SIGKILL (surfacing as signal "SIGKILL" or exit code 137 when a
        // wrapper re-reports it) means the cgroup OOM killer picked the agent
        // process itself rather than the runaway subcommand. The loop survives (it
        // is in a different cgroup), so resume the thread with a note instead of
        // dying. Do not consume a turn for the killed attempt.
        if (error?.likelyOom && !shutdownInProgress) {
          consecutiveOomRecoveries += 1;
          if (consecutiveOomRecoveries > OOM_RECOVERY_MAX) {
            throw new Error(
              `Agent was killed (likely OOM) ${consecutiveOomRecoveries} turns in a row; aborting. ` +
                `Last error: ${formatErrorMessage(error)}`,
            );
          }
          // Don't force-resume the killed thread: if the agent's own accumulated
          // context was what made it the largest process, reloading it would just
          // OOM again. Let the configured freshThreadPerTurn behavior decide —
          // fresh-per-turn configs shed the heavy context, others resume the
          // persisted thread object as usual. Either way the note is injected.
          const willResume = !CONFIG.freshThreadPerTurn && Boolean(activeThreadId);
          log(
            `Agent process was killed (likely OOM) during turn ${turnNumber + 1}: ` +
              `${formatErrorMessage(error)}. ${willResume ? "Resuming" : "Starting a fresh thread"} ` +
              `with a memory-pressure note (recovery ${consecutiveOomRecoveries}/${OOM_RECOVERY_MAX}).`,
          );
          pendingRecoveryNote = buildOomRecoveryNote();
          continue turnLoop;
        }
        throw error;
      }
    }
    consecutiveOomRecoveries = 0;
    safetyStopRecovery = null;
    consecutiveSafetyStopRecoveries = 0;
    activeThreadId = thread.id ?? turn.threadId ?? activeThreadId;
    activeThreadProfile = agentProfile;
    // --continue only applies to the first provider turn.
    continueThreadId = null;

    const phaseAttemptedAfterTurn = cleanupOnlyTurn ? state.phaseAttempted === true : true;
    await saveState({
      pendingVerification: state.pendingVerification,
      repairBase: state.repairBase,
      threadId: activeThreadId,
      threadAgent: activeThreadProfile,
      eventLogPath: buildEventLogPath(activeThreadId),
      turnsCompleted: turnNumber + 1,
      lastExitCode: phaseStatus.allRequiredPassed ? 0 : phaseStatus.failedRequiredChecks[0]?.exitCode ?? testStatus.exitCode,
      lastTestStatus: baselineForNextCheck,
      activeStage: activeStageForTurn,
      activeSubset: activeSubsetForTurn,
      activePhase: phase.name,
      phaseAttempted: phaseAttemptedAfterTurn,
      pendingCheckpoint: state.pendingCheckpoint,
      checkpointReview: state.checkpointReview,
      updatedAt: new Date().toISOString(),
    });
    state.threadId = activeThreadId;
    state.threadAgent = activeThreadProfile;
    state.lastExitCode = phaseStatus.allRequiredPassed ? 0 : phaseStatus.failedRequiredChecks[0]?.exitCode ?? testStatus.exitCode;
    state.lastTestStatus = baselineForNextCheck;
    state.activeStage = activeStageForTurn;
    state.activeSubset = activeSubsetForTurn;
    state.activePhase = phase.name;
    state.phaseAttempted = phaseAttemptedAfterTurn;
    state.pendingCheckpoint = normalizePendingCheckpoint(state.pendingCheckpoint);
    state.checkpointReview = normalizeCheckpointReviewState(state.checkpointReview);
    state.activeTurn = null;
    turnNumber += 1;
    state.turnsCompleted = turnNumber;
    try {
      await pushCurrentBranch(CONFIG.workdir);
    } catch (error) {
      log(`Failed to push branch after turn ${turnNumber}: ${formatErrorMessage(error)}`);
    }

    if (activeThreadId) {
      log(`Active thread id: ${activeThreadId}`);
    }
    if (turn.usage) {
      log(`Token usage: ${formatUsage(turn.usage)}`);
    }
    if (turn.finalResponse.trim()) {
      log(`${providerLabel} response: ${previewText(turn.finalResponse)}`);
    }
  }

  throw new Error(
    `Hit the max turn limit (${CONFIG.maxTurns}) and required phase checks still fail.`,
  );
}

function buildOomRecoveryNote() {
  const cap = resourceLimitsConfig()?.memoryMax ?? "the configured limit";
  return [
    "IMPORTANT: Your previous turn was terminated by the out-of-memory (OOM) killer.",
    `This loop caps each turn — the agent process plus every subcommand it spawns — at ${cap}`,
    "of RAM via a cgroup, and the kernel killed the largest process when that combined limit",
    "was exceeded. There are two common causes: (1) a command you ran had a runaway allocation",
    "(unbounded buffer/recursion, loading a huge file fully into memory, an infinite loop",
    "accumulating data, or a too-large parallel build); or (2) this conversation's own",
    "accumulated context plus tool output had grown very large and a normal command tipped it",
    "over. Do NOT simply re-run the same thing. Instead: prefer memory-frugal commands (stream",
    "instead of buffer, lower parallelism/-j, cap input size, read files in ranges rather than",
    "whole, avoid dumping huge outputs into the conversation), make focused incremental",
    "progress, and commit early so work is not lost if a turn is killed again.",
  ].join(" ");
}

function buildSigtermRecoveryNote() {
  return [
    "IMPORTANT: The previous attempt ended because the agent process received SIGTERM.",
    "This can happen when a broad process-matching command terminates the provider along with",
    "the intended child process. Continue the same Ralph turn from the current repository state.",
    "When stopping work you started, retain and signal the exact child PID or process group.",
    "Before using pkill, killall, or a pattern-based kill, verify the matches and ensure the",
    "pattern cannot match this agent, its provider command line, or Ralph's turn instructions.",
  ].join(" ");
}

function buildCodexIncompleteTaskContinuationPrompt() {
  return [
    "Ralph detected that the previous Codex task ended without completing this Ralph turn.",
    "Continue the active loop goal from the current repository and conversation state.",
    "Preserve the existing edits, use the latest plan and test evidence, and finish the selected",
    "checkpoint, required validation, commit, and clean-worktree handoff before returning.",
  ].join(" ");
}

function isRecoverableCodexIncompleteTask(error, provider = CONFIG.provider) {
  return provider === "codex" && error?.codexIncompleteTask === true;
}

function codexIncompleteTaskRetryMax() {
  return Number.isInteger(CODEX_INCOMPLETE_TASK_RETRY_MAX) && CODEX_INCOMPLETE_TASK_RETRY_MAX >= 0
    ? CODEX_INCOMPLETE_TASK_RETRY_MAX
    : 20;
}

function isRecoverableAgentSigterm(error) {
  return error?.killedBySignal === "SIGTERM" || error?.exitCode === 143;
}

function sigtermRecoveryMax() {
  return Number.isInteger(SIGTERM_RECOVERY_MAX) && SIGTERM_RECOVERY_MAX >= 0
    ? SIGTERM_RECOVERY_MAX
    : 3;
}

function shouldRetryTransientProviderError(error, provider = CONFIG.provider) {
  const message = formatErrorMessage(error);
  if (provider === "codex" || provider === "strands") {
    return isCodexTransientProviderMessage(message);
  }
  if (provider === "claude") {
    return isClaudeTransientProviderMessage(message);
  }
  return false;
}

function isCodexUsageLimitError(error, provider = CONFIG.provider) {
  if (provider !== "codex" && provider !== "strands") {
    return false;
  }
  if (error?.codexUsageLimit === true) {
    return true;
  }
  const errorInfo = error?.codexErrorInfo ?? error?.codex_error_info ?? null;
  if (errorInfo === "usage_limit_exceeded") {
    return true;
  }
  const message = formatErrorMessage(error);
  return /\byou(?:'|’)ve hit your usage limit\b/i.test(message) ||
    (/\busage limit\b/i.test(message) && /\btry again at\b/i.test(message));
}

function codexLimitWait(error) {
  const message = formatErrorMessage(error);
  const nowMs = Date.now();
  const resetAtMs = parseCodexUsageLimitResetAt(message);
  let waitMs = CODEX_LIMIT_FALLBACK_WAIT_MS;
  if (Number.isFinite(resetAtMs) && resetAtMs > nowMs) {
    waitMs = resetAtMs - nowMs + CODEX_LIMIT_RESET_BUFFER_MS;
  }
  const minimum = positiveFiniteNumber(CODEX_LIMIT_MIN_WAIT_MS, 60_000);
  const maximum = positiveFiniteNumber(CODEX_LIMIT_MAX_WAIT_MS, 8 * 24 * 60 * 60 * 1000);
  return {
    message,
    resetAtMs,
    waitMs: Math.min(Math.max(positiveFiniteNumber(waitMs, 15 * 60 * 1000), minimum), maximum),
  };
}

function codexLimitRetryMax() {
  return Number.isInteger(CODEX_LIMIT_RETRY_MAX) && CODEX_LIMIT_RETRY_MAX > 0
    ? CODEX_LIMIT_RETRY_MAX
    : 20;
}

function positiveFiniteNumber(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function isCodexTransientProviderMessage(message) {
  return TURN_LIFECYCLE.isCodexTransientProviderMessage(message);
}

function isClaudeTransientProviderMessage(message) {
  if (typeof message !== "string" || !message.trim()) {
    return false;
  }
  return (
    /\bserver\b.*\btemporarily limiting requests\b/i.test(message) ||
    /\btemporarily limiting requests\b/i.test(message) ||
    (/\brate limited\b/i.test(message) && /\bnot your usage limit\b/i.test(message))
  );
}

function transientProviderRetryWaitMs(attempt) {
  const safeAttempt = Math.max(1, Number.isFinite(attempt) ? attempt : 1);
  const factor = Number.isFinite(PROVIDER_TRANSIENT_RETRY_BACKOFF_FACTOR) &&
    PROVIDER_TRANSIENT_RETRY_BACKOFF_FACTOR > 1
    ? PROVIDER_TRANSIENT_RETRY_BACKOFF_FACTOR
    : 2;
  const base = Number.isFinite(PROVIDER_TRANSIENT_RETRY_INITIAL_MS) &&
    PROVIDER_TRANSIENT_RETRY_INITIAL_MS > 0
    ? PROVIDER_TRANSIENT_RETRY_INITIAL_MS
    : 60_000;
  const max = Number.isFinite(PROVIDER_TRANSIENT_RETRY_MAX_WAIT_MS) &&
    PROVIDER_TRANSIENT_RETRY_MAX_WAIT_MS > 0
    ? PROVIDER_TRANSIENT_RETRY_MAX_WAIT_MS
    : 15 * 60 * 1000;
  return Math.min(max, Math.round(base * (factor ** (safeAttempt - 1))));
}

function transientProviderRetryMax() {
  return Number.isInteger(PROVIDER_TRANSIENT_RETRY_MAX) && PROVIDER_TRANSIENT_RETRY_MAX > 0
    ? PROVIDER_TRANSIENT_RETRY_MAX
    : 20;
}

function formatDurationForLog(durationMs) {
  const seconds = Math.max(1, Math.ceil((durationMs ?? 0) / 1000));
  if (seconds < 60) {
    return `${seconds}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes < 60) {
    return remainingSeconds ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return remainingMinutes ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

function buildInitialPrompt(testStatus, gitStatus, turnNumber = null, phase = null, phaseStatus = null) {
  const defaultPrompt = buildDefaultPrompt({ testStatus, gitStatus, turnNumber, phase, phaseStatus });
  if (defaultPromptHasCurrentState(phase, resolveTemplateStage(testStatus, phaseStatus))) {
    return defaultPrompt;
  }

  return [
    defaultPrompt,
    "",
    ...buildFailureSummaryLines(testStatus, phaseStatus),
    "",
    ...buildGitStatusLines(gitStatus),
  ].join("\n");
}

function buildContinuePrompt(testStatus, gitStatus, turnNumber = null, phase = null, phaseStatus = null) {
  const defaultPrompt = buildDefaultPrompt({ testStatus, gitStatus, turnNumber, phase, phaseStatus });
  if (defaultPromptHasCurrentState(phase, resolveTemplateStage(testStatus, phaseStatus))) {
    return defaultPrompt;
  }

  const objectiveLines = buildContinueObjectiveLines(testStatus, phase, phaseStatus);
  const failureSummaryLines = buildFailureSummaryLines(testStatus, phaseStatus);

  return [
    defaultPrompt,
    "",
    ...objectiveLines,
    gitStatus.clean
      ? "The worktree is currently clean."
      : "Your previous turn left a dirty worktree. Commit intended changes before returning control.",
    "",
    ...buildGitStatusLines(gitStatus),
    "",
    ...failureSummaryLines,
  ].join("\n");
}

function buildCleanWorktreePrompt(gitStatus, testStatus, turnNumber = null, phase = null, phaseStatus = null) {
  return [
    `Clean up \`${phase?.name ?? "current"}\` for ${formatTargetLabel(
      phaseStatus?.stage ?? testStatus?.targetStage ?? getObjectiveTargetStage(testStatus),
      phaseStatus?.subset ?? testStatus?.targetSubset ?? null,
    )}.`,
    "",
    "The required checks now pass, but the worktree is not clean yet.",
    "Commit the intended changes now so `git status --short` is empty before handing control back.",
    "Do not discard intended work. Create the appropriate commit(s) and leave the repository clean.",
    "",
    ...buildTestStatusLines(testStatus),
    ...buildCheckResultLines(phaseStatus),
    "",
    ...buildGitStatusLines(gitStatus),
  ].join("\n");
}

function buildGitStatusLines(gitStatus) {
  return gitStatus.clean
    ? ["Current `git status --short`: empty"]
    : ["Current `git status --short`:", trimmedOutput(gitStatus.output)];
}

function buildContinueObjectiveLines(testStatus, phase = null, phaseStatus = null) {
  const lines = [];
  const targetStage = getObjectiveTargetStage(testStatus);
  const targetSubset = testStatus?.targetSubset ?? phaseStatus?.subset ?? null;
  const reportTarget = targetStage
    ? buildTestCommandForStage(targetStage, targetSubset)
    : getTestStatusCommand(testStatus);

  if (phaseStatus?.allRequiredPassed && phase?.runWhenChecksPass) {
    lines.push(
      `All required checks currently pass for phase \`${phase.name}\`. Complete the phase work described in the prompt before returning.`,
    );
    return lines;
  }

  if (phaseStatus?.failedRequiredChecks?.length > 0) {
    const failedChecks = phaseStatus.failedRequiredChecks
      .map((check) => `\`${check.name}\``)
      .join(", ");
    lines.push(`Required check(s) ${failedChecks} are failing and must pass before this phase can complete.`);
  }

  if (testStatus.regressions.length > 0) {
    lines.push(
      `Latest commit(s) caused regressions in ${formatStageList(testStatus.regressions)}. ` +
        `Fix them as blockers for the current target \`${reportTarget}\`.`,
    );
  }

  if (testStatus?.passingThrough && testStatus?.failingStage) {
    lines.push(
      `Assignments through \`${testStatus.passingThrough}\` already pass.`,
      `Your task for this turn is to implement the code required to make ` +
        `\`${reportTarget}\` fully pass before returning, without causing regressions for previous ` +
        "assignments.",
    );
    return lines;
  }

  if (testStatus?.failingStage) {
    lines.push(
      `\`${reportTarget}\` is still failing, continue work on that stage until it fully passes.`,
    );
    return lines;
  }

  lines.push(
    `I reran \`${getTestStatusCommand(testStatus)}\` from the repository root and it still fails.`,
    `Latest exit code: ${testStatus.exitCode}`,
  );
  return lines;
}

function buildFailureSummaryLines(testStatus, phaseStatus = null) {
  const lines = [`Latest exit code: ${testStatus.exitCode}`];

  lines.push(...buildTestStatusLines(testStatus));
  if (phaseStatus) {
    lines.push(...buildCheckResultLines(phaseStatus));
  }

  if (testStatus.regressions.length > 0) {
    lines.push(`Regression summary: ${formatStageList(testStatus.regressions)} regressed.`);
  }

  const firstBlockerLine = formatFirstBlockerLine(testStatus);
  if (firstBlockerLine) {
    lines.push(firstBlockerLine);
  }
  lines.push(...buildTimeoutGuidanceLines(testStatus));

  lines.push(
    `Full primary check output is in \`${path.join(CONFIG.stateDir, "last-test.log")}\` if you need more detail.`,
    "After the current blocker is fixed, rerun the required command and keep going until Ralph's configured success condition passes.",
  );

  return lines;
}

function buildDefaultPrompt({ testStatus, gitStatus, turnNumber = null, phase = null, phaseStatus = null }) {
  const template = getDefaultPromptTemplate(phase, resolveTemplateStage(testStatus, phaseStatus));
  return renderTemplateContent(
    template,
    buildTemplateContext({ testStatus, gitStatus, turnNumber, phase, phaseStatus }),
  );
}

function getDefaultPromptTemplate(phase = null, stage = null) {
  const stageTemplate = phase && stage
    ? PROMPT_PARTIALS.phaseStagePrompts?.[phase.name]?.[stage]?.content
    : null;
  return stageTemplate
    ?? (phase && PROMPT_PARTIALS.phasePrompts?.[phase.name]?.content
    ? PROMPT_PARTIALS.phasePrompts[phase.name].content
    : PROMPT_PARTIALS.defaultPrompt?.content ?? DEFAULT_PROMPT);
}

function defaultPromptHasCurrentState(phase = null, stage = null) {
  return /\{\{\s*(?:currentState|briefState)\s*\}\}/.test(getDefaultPromptTemplate(phase, stage));
}

function resolveTemplateStage(testStatus, phaseStatus = null) {
  return (
    normalizeStageName(phaseStatus?.stage) ??
    normalizeStageName(testStatus?.targetStage) ??
    normalizeStageName(testStatus?.failingStage) ??
    normalizeStageName(testStatus?.passingThrough)
  );
}

function buildTemplateContext({ testStatus, gitStatus, turnNumber = null, phase = null, phaseStatus = null }) {
  phase = phase ?? CONFIG.phases[0];
  const primaryCheck = phaseStatus?.primaryCheck ?? { command: getTestStatusCommand(testStatus), name: getPrimaryCheck().name };
  const activeStage = phaseStatus?.stage ?? testStatus?.targetStage ?? resolveActiveTestStage({
    activeStage: testStatus?.targetStage,
    lastTestStatus: testStatus,
  });
  const activeSubset = phaseStatus?.subset ?? testStatus?.targetSubset ?? resolveActiveTestSubset({
    activeStage,
    activeSubset: testStatus?.targetSubset,
    lastTestStatus: testStatus,
  }, activeStage);
  const testStatusLines = buildTestStatusLines(testStatus);
  const checkResultLines = phaseStatus ? buildCheckResultLines(phaseStatus) : [];
  const gitStatusLines = buildGitStatusLines(gitStatus);
  const continueObjectiveLines = buildContinueObjectiveLines(testStatus, phase, phaseStatus);
  const failureSummaryLines = buildFailureSummaryLines(testStatus, phaseStatus);
  const goalTaskLines = buildLoopGoalTaskLines({ testStatus, gitStatus, phase, phaseStatus });
  const modelValidationLines = buildModelValidationLines({ testStatus, phaseStatus });
  const failedRequiredCheckDetailsLines = buildFailedRequiredCheckDetailsLines(phaseStatus);
  const priorStageSubsets = getPriorTestSubsetNames(activeStage, activeSubset);
  const currentStateLines = buildCurrentStateLines({
    testStatus,
    gitStatus,
    turnNumber,
    phase,
    phaseStatus,
    continueObjectiveLines,
    failureSummaryLines,
    gitStatusLines,
  });

  return {
    defaultPrompt: DEFAULT_PROMPT,
    repairFor: phaseStatus?.repairFor ?? "",
    repairBase: phaseStatus?.repairBase ?? "the parent of the first repair commit (identify it from git log and the stage notes)",
    runName: CONFIG.runName,
    name: CONFIG.name,
    workdir: CONFIG.workdir,
    stateDir: CONFIG.stateDir,
    phaseName: phase.name,
    activePhase: phase.name,
    phaseChecks: formatPhaseChecksForTemplate(phase, activeStage, activeSubset),
    checkResults: checkResultLines.join("\n"),
    checkResultsBlock: checkResultLines.join("\n"),
    checkResultsJson: JSON.stringify(phaseStatus ?? null, null, 2),
    failedRequiredCheckDetails: failedRequiredCheckDetailsLines.join("\n"),
    failedRequiredCheckDetailsBlock: failedRequiredCheckDetailsLines.join("\n"),
    modelValidation: modelValidationLines.join("\n"),
    modelValidationCommands: modelValidationLines.join("\n"),
    briefState: buildBriefStateLines({ testStatus, gitStatus, phase, phaseStatus }).join("\n"),
    primaryCheckName: primaryCheck.name ?? "",
    primaryCheckCommand: primaryCheck.command ?? getTestStatusCommand(testStatus),
    testCommand: primaryCheck.command ?? getTestStatusCommand(testStatus),
    testCommandTemplate: primaryCheck.commandTemplate ?? CONFIG.testCommand,
    testStage: activeStage ?? "",
    stageNumber: activeStage?.slice(2) ?? "",
    testSubset: activeSubset ?? "",
    subset: activeSubset ?? "",
    testSubsetShell: shellEscape(activeSubset ?? ""),
    subsetShell: shellEscape(activeSubset ?? ""),
    testSubsetOrFull: activeSubset ?? "full-stage",
    testSubsetOrFullShell: shellEscape(activeSubset ?? "full-stage"),
    testSubsetStage: buildStageScopedTestSubset(activeStage, activeSubset),
    testSubsetStageShell: shellEscape(buildStageScopedTestSubset(activeStage, activeSubset)),
    testSubsetStageMakeArg: activeStage && activeSubset
      ? `GLOB=${shellEscape(buildStageScopedTestSubset(activeStage, activeSubset))}`
      : "",
    testStagePrefixSubset: buildStagePrefixTestSubset(activeStage, activeSubset),
    testStagePrefixSubsetShell: shellEscape(buildStagePrefixTestSubset(activeStage, activeSubset)),
    testStagePrefixMakeArg: activeStage && buildStagePrefixTestSubset(activeStage, activeSubset)
      ? `GLOB=${shellEscape(buildStagePrefixTestSubset(activeStage, activeSubset))}`
      : "",
    stagePrefixTestCommand: buildStagePrefixTestCommand(activeStage, activeSubset),
    testSubsetLabel: formatSubsetLabel(activeSubset),
    priorStageSubsetsCount: String(priorStageSubsets.length),
    priorStageSubsetsTestCommand: buildPriorStageSubsetsCheckCommand(activeStage, activeSubset),
    targetLabel: formatTargetLabel(activeStage, activeSubset),
    targetLabelShell: shellEscape(formatTargetLabel(activeStage, activeSubset)),
    turnNumber: turnNumber == null ? "" : String(turnNumber),
    exitCode: String(testStatus?.exitCode ?? ""),
    failingStage: testStatus?.failingStage ?? "",
    passingThrough: testStatus?.passingThrough ?? "",
    firstFailureLine: testStatus?.firstFailureLine ?? "",
    firstFailureBlocker: formatFirstBlockerLine(testStatus),
    firstFailureKind: testStatus?.firstFailureKind ?? "",
    timeoutGuidance: buildTimeoutGuidanceLines(testStatus).join("\n"),
    regressions: formatStageList(testStatus?.regressions ?? []),
    testStatusSummary: formatTestStatusSummary(testStatus),
    stageBreakdown: testStatus?.stages?.length ? formatStageBreakdown(testStatus) : "",
    testStatusBlock: testStatusLines.join("\n"),
    testStatusJson: JSON.stringify(testStatus, null, 2),
    gitStatus: gitStatusLines.join("\n"),
    gitStatusBlock: gitStatusLines.join("\n"),
    gitStatusOutput: gitStatus.clean ? "empty" : trimmedOutput(gitStatus.output),
    currentState: currentStateLines.join("\n"),
    worktreeHandoff: gitStatus.clean
      ? "The worktree is currently clean."
      : "Your previous turn left a dirty worktree. Commit intended changes before returning control.",
    continueObjective: continueObjectiveLines.join("\n"),
    failureSummary: failureSummaryLines.join("\n"),
    lastTestLogPath: path.join(CONFIG.stateDir, "last-test.log"),
    goalTask: goalTaskLines.join("\n"),
    goalHandoffRequirement:
      phaseStatus?.allRequiredPassed && !gitStatus.clean
        ? ""
        : "Commit cohesive progress as you go; before handing control back, ensure all intended work is committed and `git status --short` is empty.",
  };
}

function renderTemplateContent(template, context) {
  return normalizeRenderedPrompt(
    template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_match, key) =>
      context[key] == null ? "" : String(context[key]),
    ),
  );
}

function buildBriefStateLines({ testStatus, gitStatus, phase = null, phaseStatus = null }) {
  const stage = phaseStatus?.stage ?? testStatus?.targetStage ?? "";
  const subset = phaseStatus?.subset ?? testStatus?.targetSubset ?? null;
  const primaryCommand = phaseStatus?.primaryCheck?.command ?? getTestStatusCommand(testStatus);
  const lines = [
    `- target: \`${formatTargetLabel(stage, subset)}\``,
    `- phase: \`${phase?.name ?? ""}\``,
    `- required check: \`${primaryCommand}\``,
    `- git status: ${gitStatus.clean ? "clean" : "dirty"}`,
  ];
  if (phaseStatus?.checks?.length) {
    lines.push(`- check status: ${formatPhaseCheckResults(phaseStatus)}`);
  }
  if (phaseStatus?.failedRequiredChecks?.length) {
    const failedChecks = phaseStatus.failedRequiredChecks.map((check) => check.name).join(", ");
    lines.push(`- failing required checks: ${failedChecks}`);
  }
  if (phaseStatus?.pendingCheckpoint) {
    lines.push(`- pending checkpoint: ${formatPendingCheckpoint(phaseStatus.pendingCheckpoint)}`);
  }
  if (phaseStatus?.checkpointReview) {
    lines.push(
      `- accepted checkpoints since review: ${phaseStatus.checkpointReview.acceptedSinceReview} ` +
        `(total ${phaseStatus.checkpointReview.acceptedTotal})`,
    );
  }
  return lines;
}

function buildCurrentStateLines({
  testStatus,
  gitStatus,
  turnNumber = null,
  phase = null,
  phaseStatus = null,
  continueObjectiveLines = null,
  failureSummaryLines = null,
  gitStatusLines = null,
}) {
  const lines = [];
  const objectiveLines = continueObjectiveLines ?? buildContinueObjectiveLines(testStatus, phase, phaseStatus);
  const summaryLines = failureSummaryLines ?? buildFailureSummaryLines(testStatus, phaseStatus);
  const statusLines = gitStatusLines ?? buildGitStatusLines(gitStatus);

  if (turnNumber != null) {
    lines.push(`- Ralph turn: ${turnNumber}`);
  }
  lines.push(
    `- Run: ${CONFIG.runName}`,
    `- Workdir: \`${CONFIG.workdir}\``,
  );
  if (phase?.name) {
    lines.push(`- Current phase: \`${phase.name}\``);
    const agent = resolvePhaseAgentProfile(phase);
    lines.push(
      `- Current agent: \`${agent.provider}/${agent.model}/${agent.reasoningEffort ?? "default"}\``,
    );
  }
  if (testStatus?.targetStage) {
    lines.push(`- Current stage: \`${testStatus.targetStage}\``);
  }
  const activeSubset = testStatus?.targetSubset ?? phaseStatus?.subset ?? null;
  if (activeSubset) {
    lines.push(`- Current test subset: \`${activeSubset}\``);
  } else if (isSliceDriverMode()) {
    lines.push("- Current test subset: full stage");
  }
  lines.push("", "Required checks:");
  if (phaseStatus?.checks?.length) {
    for (const check of phaseStatus.checks) {
      lines.push(
        `- ${check.name}: \`${check.command}\` (${check.required ? "required" : "optional"})`,
      );
    }
  } else if (phase) {
    lines.push(...formatPhaseChecksForTemplate(phase, testStatus?.targetStage, testStatus?.targetSubset).split("\n"));
  } else {
    lines.push(`- ${getPrimaryCheck().name}: \`${getTestStatusCommand(testStatus)}\` (required, primary)`);
  }

  if (objectiveLines.length > 0) {
    lines.push("", "Current task:", ...objectiveLines.map((line) => `- ${line}`));
  }

  lines.push(
    "",
    `Latest test status: ${formatTestStatusSummary(testStatus)}`,
  );
  if (testStatus?.stages?.length) {
    lines.push(`Stage breakdown: ${formatStageBreakdown(testStatus)}`);
  }
  if (phaseStatus?.checks?.length) {
    lines.push(...buildCheckResultLines(phaseStatus));
  }
  if (phaseStatus?.pendingCheckpoint) {
    lines.push(`Pending checkpoint: ${formatPendingCheckpoint(phaseStatus.pendingCheckpoint)}.`);
  }
  if (phaseStatus?.checkpointReview) {
    lines.push(
      `Accepted checkpoints since review: ${phaseStatus.checkpointReview.acceptedSinceReview}; ` +
        `total accepted for this target: ${phaseStatus.checkpointReview.acceptedTotal}.`,
    );
  }
  const firstBlockerLine = formatFirstBlockerLine(testStatus);
  if (firstBlockerLine) {
    lines.push(firstBlockerLine);
  }
  lines.push(...buildTimeoutGuidanceLines(testStatus));
  if (testStatus?.regressions?.length) {
    lines.push(`Regressions: ${formatStageList(testStatus.regressions)}`);
  }

  lines.push(
    `Last full test output: \`${path.join(CONFIG.stateDir, "last-test.log")}\``,
    "",
    "Repository status:",
    ...statusLines,
  );

  if (summaryLines.length > 0) {
    lines.push("", "Detailed latest state:", ...summaryLines);
  }

  return lines;
}

function normalizeRenderedPrompt(value) {
  return value
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function attachPortableGoalPrompt(prompt, goal, agentProfile = null) {
  if (!goal) {
    return prompt;
  }

  const isPortableGoal = goal.provider === "ralph-portable";
  const provider = agentProfile?.provider ?? CONFIG.provider;
  if (provider === "codex" && !isPortableGoal) {
    return prompt;
  }

  if (provider === "agy") {
    // AgyThread supplies the objective and turn instructions to native /goal.
    return prompt;
  }

  if (provider === "claude") {
    // Claude Code has goal mode built in, so the goal is delivered through the
    // native `/goal` command instead of prompt text. ClaudeThread sends
    // `/goal <objective>` as the turn message and carries this prompt as
    // appended system instructions, mirroring how Codex keeps the goal and the
    // turn prompt separate.
    return prompt;
  }

  return normalizeRenderedPrompt([
    prompt,
    "",
    "## Ralph Portable Goal",
    "",
    "This is the active Ralph loop goal. Treat it as mandatory state for this turn.",
    provider !== "antigravity"
      ? "Ralph will verify the external checks after this turn; keep working until the goal and prompt criteria are actually satisfied."
      : "Use `get_ralph_goal` if you need the current goal repeated. Use `report_ralph_progress` for notable progress. Call `complete_ralph_goal` only when you believe the goal is ready for Ralph's external checks; Ralph will still verify with real commands before advancing.",
    "",
    goal.objective,
  ].join("\n"));
}

const CLAUDE_GOAL_CONDITION_MAX_CHARS = 4000;

function truncateClaudeGoalCondition(text) {
  const chars = Array.from(text.trim());
  if (chars.length <= CLAUDE_GOAL_CONDITION_MAX_CHARS) {
    return text.trim();
  }
  return `${chars.slice(0, CLAUDE_GOAL_CONDITION_MAX_CHARS - 40).join("")}\n[goal text truncated by Ralph]`;
}

function analyzeTestProgress(output, previousStatus = null, options = {}) {
  const normalizedOutput = typeof output === "string" ? output : "";
  const stagePattern = /^===== (pa\d+) =====$/gm;
  const stageHeaders = [...normalizedOutput.matchAll(stagePattern)].map((match) => ({
    name: match[1],
    index: match.index ?? 0,
  }));
  const firstFailureLine = findFirstFailureLine(normalizedOutput);
  const reportSummary = parseReportSummary(normalizedOutput);

  let stages = stageHeaders.map((stage, index) => {
    const start = stage.index;
    const end = index + 1 < stageHeaders.length ? stageHeaders[index + 1].index : normalizedOutput.length;
    return parseStageStatus(stage.name, normalizedOutput.slice(start, end), options);
  });
  if (stages.length === 0 && options.targetStage) {
    const syntheticStage = parseStageStatus(options.targetStage, normalizedOutput, options);
    const directStageCommand = TEST_PROGRESS_EVIDENCE.directStageTestCommand(options.command);
    if (
      syntheticStage.status === "unknown" &&
      directStageCommand?.stage === options.targetStage &&
      !directStageCommand.hasSubset &&
      !normalizeTestSubset(options.targetSubset) &&
      !/\b(?:GLOB|TEST)\s*=/.test(options.command ?? "") &&
      options.exitCode === 0 &&
      reportSummary?.allPassed &&
      reportSummary.hasCounts &&
      reportSummary.total > 0 &&
      reportSummary.passed === reportSummary.total
    ) {
      // Quiet direct-stage checks may print only their counted success summary.
      // Its command supplies the stage identity; cumulative reports do not.
      setStageStatus(syntheticStage, "pass", reportSummary.passed, reportSummary.total);
    }
    if (syntheticStage.status !== "unknown" || syntheticStage.targets.length > 0) {
      stages = [syntheticStage];
    }
  }
  // A quiet direct-stage failure can have only diagnostics and its counted
  // summary. Its denominator describes the executed suite, just like a quiet
  // success; directory hints can include excluded regression/debug fixtures.
  const directStageCommand = TEST_PROGRESS_EVIDENCE.directStageTestCommand(options.command);
  if (isFullStageCountContext(options) && directStageCommand &&
      directStageCommand.stage === options.targetStage &&
      reportSummary?.hasCounts && !reportSummary.allPassed &&
      reportSummary.passed >= 0 && reportSummary.passed < reportSummary.total &&
      stages.length <= 1 && stageHeaders.length <= 1 &&
      (!stages.length || (stages[0].name === options.targetStage && stages[0].targets.length === 0))) {
    const stage = stages[0] ?? parseStageStatus(options.targetStage, normalizedOutput, options);
    setStageStatus(stage, "fail", reportSummary.passed, reportSummary.total);
    stages = [stage];
  }
  // Reconciled, complete reports describe the current suite. Historical hints
  // exist for partial/fail-fast output, not as a floor on a new full report.
  if (isFullStageCountContext(options) && reportSummary?.hasCounts &&
      stageCountsMatchReportSummary(stages, reportSummary) &&
      stages.every(stage => stage.targets.every(target => target.evidence === "exact"))) {
    for (const stage of stages) {
      stage.totalFromReport = true;
      STAGE_COUNT_HINTS.set(stage.name, {
        name: stage.name, status: "pass", passed: stage.total, total: stage.total,
      });
    }
  }
  applyReportSummaryToStages(stages, previousStatus, reportSummary, options);
  applyStageCountHintFloors(stages, options);

  // A successful counted lane cannot override a failing control/build lane.
  if (options.exitCode != null && options.exitCode !== 0 &&
      !stages.some(stage => stage.status === "fail")) {
    const target = stages.find(stage => stage.name === options.targetStage) ??
      (stages.length === 1 ? stages[0] : null);
    if (target) {
      target.status = "fail";
      target.failed = Math.max(1, target.failed ?? 0);
    }
  }

  const failingIndex = stages.findIndex((stage) => stage.status === "fail");
  const failingStage = failingIndex >= 0 ? stages[failingIndex].name : null;
  const stageNames = stages.map((stage) => stage.name);
  const canInferPassingThrough = isContiguousStagePrefix(stageNames);
  const passingThrough =
    canInferPassingThrough && failingIndex > 0
      ? stages[failingIndex - 1].name
      : canInferPassingThrough &&
          failingIndex < 0 &&
          stages.length > 0 &&
          stages.every((stage) => stage.status === "pass")
        ? stages[stages.length - 1].name
        : null;

  const previousPassingStages = new Set(
    (previousStatus?.stages ?? [])
      .filter((stage) => stage?.status === "pass" && typeof stage.name === "string")
      .map((stage) => stage.name),
  );
  const regressions = stages
    .filter((stage) => previousPassingStages.has(stage.name) && stage.status === "fail")
    .map((stage) => stage.name);

  const stagePassedTotal = stages.reduce((sum, stage) => sum + stage.passed, 0);
  const stagePassedUpperTotal = stages.reduce(
    (sum, stage) => sum + (stage.passedUpperBound ?? stage.passed),
    0,
  );
  const stageCountTotal = stages.reduce((sum, stage) => sum + stage.total, 0);
  const testsPassed = Math.max(reportSummary?.passed ?? 0, stagePassedTotal);
  const testsPassedUpperBound = reportSummary?.hasCounts
    ? testsPassed
    : Math.max(testsPassed, stagePassedUpperTotal);
  const testsTotal = Math.max(reportSummary?.total ?? 0, stageCountTotal);
  const stagesPassed = stages.filter((stage) => stage.status === "pass").length;
  const timeoutFailures = stages.reduce((sum, stage) => sum + (stage.timeouts ?? 0), 0);
  const timeoutExpectationFailures = stages.reduce(
    (sum, stage) => sum + (stage.timeoutExpectations ?? 0),
    0,
  );
  const reportSummaryHasCounts = reportSummary
    ? Number.isFinite(reportSummary.passed) && Number.isFinite(reportSummary.total)
    : false;

  return {
    recordedAt: new Date().toISOString(),
    command: options.command ?? getPrimaryCheck().command,
    commandTemplate: options.commandTemplate ?? getPrimaryCheck().command,
    targetStage: options.targetStage ?? null,
    targetSubset: normalizeTestSubset(options.targetSubset) ?? null,
    usesStageTemplate: Boolean(options.usesStageTemplate),
    usesSubsetTemplate: Boolean(options.usesSubsetTemplate),
    exitCode: options.exitCode ?? null,
    allTestsPassed:
      (options.exitCode == null || options.exitCode === 0) &&
      (reportSummary?.allPassed ||
      (stages.length > 0 &&
        stagesPassed === stages.length &&
        stages.every((stage) => stage.status === "pass") &&
        (options.exitCode ?? 1) === 0)),
    stageCount: stages.length,
    stagesPassed,
    testsPassed,
    testsPassedUpperBound,
    testsUnknown: Math.max(0, testsPassedUpperBound - testsPassed),
    testsTotal,
    failingStage,
    passingThrough,
    firstFailureLine: firstFailureLine ?? null,
    firstFailureKind: classifyFailureLine(firstFailureLine),
    timeoutFailures,
    timeoutExpectationFailures,
    hasReportSummary: Boolean(reportSummary),
    reportSummaryHasCounts,
    regressions,
    stages,
  };
}

function parseReportSummary(output) {
  const allPassedMatch = output.match(
    /^===== ALL TESTS PASSED SUCCESSFULLY!(?: \((\d+)\s*\/\s*(\d+)\))? =====$/m,
  );
  if (allPassedMatch) {
    return {
      allPassed: true,
      passed: parseOptionalCount(allPassedMatch[1]),
      total: parseOptionalCount(allPassedMatch[2]),
      hasCounts: allPassedMatch[1] != null && allPassedMatch[2] != null,
    };
  }

  const summaryMatch = output.match(/^===== TEST SUMMARY: (\d+)\s*\/\s*(\d+) TESTS PASSED =====$/m);
  if (summaryMatch) {
    return {
      allPassed: false,
      passed: Number.parseInt(summaryMatch[1], 10),
      total: Number.parseInt(summaryMatch[2], 10),
      hasCounts: true,
    };
  }

  return null;
}

function parseOptionalCount(value) {
  if (value == null) {
    return null;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function isContiguousStagePrefix(stageNames) {
  if (!Array.isArray(stageNames) || stageNames.length === 0) {
    return false;
  }
  return stageNames.every((stageName, index) => stageNumber(stageName) === index + 1);
}

function stageNumber(stageName) {
  const match = String(stageName ?? "").match(/^pa(\d+)$/);
  return match ? Number.parseInt(match[1], 10) : null;
}

function applyReportSummaryToStages(stages, previousStatus, reportSummary, options = {}) {
  if (!reportSummary || stages.length === 0) {
    return;
  }

  const previousStages = new Map(
    (previousStatus?.stages ?? [])
      .filter((stage) => stage?.name)
      .map((stage) => [stage.name, stage]),
  );
  applyPreviousStageCounts(stages, previousStages, reportSummary);
  applyInferredCurrentStageCountAnchor(stages, reportSummary, options);
  applyStageCountHintFloors(stages, options);
  for (const stage of stages) {
    const previous = previousStages.get(stage.name);
    const hint = getStageCountHint(stage.name);
    if (stage.status === "unknown" && previous?.status === "pass" && hasStageCounts(previous)) {
      setStageStatus(stage, "pass", previous.passed, previous.total);
    } else if (
      stage.status === "fail" &&
      !hasStageCounts(stage) &&
      previous?.status === "pass" &&
      hasStageCounts(previous) &&
      Number.isFinite(stage.failed)
    ) {
      setStageStatus(stage, "fail", Math.max(0, previous.total - stage.failed), previous.total);
    } else if (
      stage.status === "fail" &&
      !hasStageCounts(stage) &&
      hint &&
      Number.isFinite(stage.failed)
    ) {
      setStageStatus(stage, "fail", Math.max(0, hint.total - stage.failed), hint.total);
    }
  }
  applyStageCountHintFloors(stages, options);
  inferEmptyReportStagesPassed(stages);

  if (reportSummary.allPassed) {
    inferAllStagesPassed(stages, reportSummary);
    return;
  }

  const failingIndex = stages.findIndex((stage) => stage.status === "fail");
  if (failingIndex < 0) {
    return;
  }

  if (stageCountsMatchReportSummary(stages, reportSummary)) {
    return;
  }

  inferPreviousStagesPassed(stages.slice(0, failingIndex), reportSummary.passed);

  const failingStage = stages[failingIndex];
  if (hasStageCounts(failingStage)) {
    return;
  }

  const canAllocateFailingCounts =
    failingIndex === 0 || stages.slice(0, failingIndex).every((stage) => hasStageCounts(stage));
  if (!canAllocateFailingCounts) {
    setStageStatus(failingStage, "fail", failingStage.passed, failingStage.total);
    return;
  }

  const passedBefore = stages
    .slice(0, failingIndex)
    .reduce((sum, stage) => sum + (stage.passed ?? 0), 0);
  const totalBefore = stages
    .slice(0, failingIndex)
    .reduce((sum, stage) => sum + (stage.total ?? 0), 0);
  const failingPassed =
    reportSummary.passed == null
      ? failingStage.passed
      : Math.max(0, reportSummary.passed - passedBefore);
  const failingTotal =
    reportSummary.total == null
      ? Math.max(failingStage.total, failingPassed)
      : Math.max(failingPassed, reportSummary.total - totalBefore);
  setStageStatus(failingStage, "fail", failingPassed, failingTotal);
}

function inferEmptyReportStagesPassed(stages) {
  for (const stage of stages) {
    if (isEmptyUnknownStageReport(stage)) {
      const hint = getStageCountHint(stage.name);
      setStageStatus(stage, "pass", hint?.passed ?? stage.passed, hint?.total ?? stage.total);
    }
  }
}

function isEmptyUnknownStageReport(stage) {
  return stage?.status === "unknown" &&
    (stage.failed ?? 0) === 0 &&
    (stage.timeouts ?? 0) === 0 &&
    (stage.timeoutExpectations ?? 0) === 0 &&
    (stage.targets?.length ?? 0) === 0;
}

function getStageCountHint(stageName) {
  const hint = STAGE_COUNT_HINTS.get(stageName);
  return hasStageCounts(hint) ? hint : null;
}

function applyInferredCurrentStageCountAnchor(stages, reportSummary, options = {}) {
  if (!isFullStageCountContext(options) || reportSummary?.total == null || stages.length === 0) {
    return;
  }
  const targetStage =
    normalizeStageName(options.targetStage) ??
    stages.find((stage) => stage.status === "fail")?.name ??
    stages.at(-1)?.name;
  const targetIndex = stages.findIndex((stage) => stage.name === targetStage);
  if (targetIndex < 0) {
    return;
  }
  if (stages.slice(0, targetIndex).some((stage) => stage.status !== "pass")) {
    return;
  }

  let knownOtherTotal = 0;
  let knownOtherPassed = 0;
  for (const [index, stage] of stages.entries()) {
    if (index === targetIndex) {
      continue;
    }
    const known = hasStageCounts(stage) ? stage : getStageCountHint(stage.name);
    if (!hasStageCounts(known)) {
      return;
    }
    knownOtherTotal += known.total;
    knownOtherPassed += known.status === "pass" ? known.total : known.passed;
  }

  const inferredTotal = Math.max(0, reportSummary.total - knownOtherTotal);
  if (inferredTotal <= 0) {
    return;
  }

  const target = stages[targetIndex];
  if (target.totalFromReport) return;
  const hint = getStageCountHint(target.name);
  const anchoredTotal = Math.max(target.total ?? 0, hint?.total ?? 0, inferredTotal);
  if (anchoredTotal <= (target.total ?? 0)) {
    rememberStageCountHint(target.name, anchoredTotal);
    return;
  }
  const inferredPassed = reportSummary.passed == null
    ? target.passed
    : Math.max(0, Math.min(anchoredTotal, reportSummary.passed - knownOtherPassed));
  const passed = target.status === "pass"
    ? anchoredTotal
    : Math.max(target.passed ?? 0, inferredPassed);
  setStageStatus(target, target.status, passed, anchoredTotal);
  rememberStageCountHint(target.name, anchoredTotal);
}

function applyStageCountHintFloors(stages, options = {}) {
  if (!isFullStageCountContext(options)) {
    return;
  }
  for (const stage of stages) {
    if (stage.totalFromReport) continue;
    const hint = getStageCountHint(stage.name);
    if (!hint || hint.total <= (stage.total ?? 0)) {
      continue;
    }
    if (stage.status === "pass") {
      setStageStatus(stage, "pass", hint.total, hint.total);
      continue;
    }
    const anchored = TEST_PROGRESS_EVIDENCE.anchorPartialStageEvidence(stage, hint.total);
    if (anchored) {
      setStageStatus(
        stage,
        stage.status,
        anchored.passed,
        anchored.total,
        anchored.passedUpperBound,
      );
    }
  }
}

function isFullStageCountContext(options = {}) {
  return !normalizeTestSubset(options.targetSubset) &&
    !/\b(?:GLOB|TEST)\s*=/.test(options.command ?? "") &&
    !TEST_PROGRESS_EVIDENCE.directStageTestCommand(options.command)?.hasSubset;
}

function rememberStageCountHint(stageName, total) {
  const stage = normalizeStageName(stageName);
  if (!stage || !Number.isFinite(total) || total <= 0) {
    return;
  }
  const previous = STAGE_COUNT_HINTS.get(stage);
  if (!previous || total > previous.total) {
    STAGE_COUNT_HINTS.set(stage, {
      name: stage,
      status: "pass",
      passed: total,
      total,
    });
  }
}

function applyPreviousStageCounts(stages, previousStages, reportSummary) {
  const snapshots = stages.map((stage) => ({
    stage,
    status: stage.status,
    passed: stage.passed,
    total: stage.total,
  }));

  for (const stage of stages) {
    const previous = previousStages.get(stage.name);
    if (hasStageCounts(stage) || !hasStageCounts(previous)) {
      continue;
    }

    if (stage.status === "fail") {
      const failed = Number.isFinite(stage.failed) ? stage.failed : 0;
      setStageStatus(stage, "fail", Math.max(0, previous.total - failed), previous.total);
    } else if (stage.status === "unknown") {
      setStageStatus(stage, "pass", previous.total, previous.total);
    }
  }

  if (reportSummary?.passed == null || reportSummary?.total == null) {
    return;
  }
  if (stageCountsMatchReportSummary(stages, reportSummary)) {
    return;
  }

  for (const snapshot of snapshots) {
    snapshot.stage.status = snapshot.status;
    snapshot.stage.passed = snapshot.passed;
    snapshot.stage.total = snapshot.total;
  }
}

function stageCountsMatchReportSummary(stages, reportSummary) {
  if (reportSummary?.passed == null || reportSummary?.total == null) {
    return false;
  }
  if (!stages.every((stage) => hasStageCounts(stage))) {
    return false;
  }
  const passed = stages.reduce((sum, stage) => sum + stage.passed, 0);
  const total = stages.reduce((sum, stage) => sum + stage.total, 0);
  return passed === reportSummary.passed && total === reportSummary.total;
}

function inferAllStagesPassed(stages, reportSummary) {
  const unresolved = stages.filter((stage) => stage.status !== "pass" || !hasStageCounts(stage));
  const knownTotal = stages
    .filter((stage) => !unresolved.includes(stage))
    .reduce((sum, stage) => sum + (stage.total ?? 0), 0);
  const remaining =
    reportSummary.total == null ? null : Math.max(0, reportSummary.total - knownTotal);

  for (const stage of unresolved) {
    if (unresolved.length === 1 && remaining != null) {
      setStageStatus(stage, "pass", remaining, remaining);
    } else {
      setStageStatus(stage, "pass", stage.passed, stage.total);
    }
  }
}

function inferPreviousStagesPassed(stages, passedCount) {
  const unresolved = stages.filter((stage) => stage.status !== "pass" || !hasStageCounts(stage));
  const knownTotal = stages
    .filter((stage) => !unresolved.includes(stage))
    .reduce((sum, stage) => sum + (stage.total ?? 0), 0);
  const remaining = passedCount == null ? null : Math.max(0, passedCount - knownTotal);

  for (const stage of unresolved) {
    if (unresolved.length === 1 && remaining != null) {
      setStageStatus(stage, "pass", remaining, remaining);
    } else {
      setStageStatus(stage, "pass", stage.passed, stage.total);
    }
  }
}

function hasStageCounts(stage) {
  return Number.isFinite(stage?.passed) && Number.isFinite(stage?.total) && stage.total > 0;
}

function setStageStatus(stage, status, passed, total, passedUpperBound = passed) {
  stage.status = status;
  stage.passed = Number.isFinite(passed) ? passed : 0;
  stage.total = Number.isFinite(total) ? total : 0;
  stage.passedUpperBound = Number.isFinite(passedUpperBound)
    ? Math.max(stage.passed, Math.min(stage.total, passedUpperBound))
    : stage.passed;
  stage.unknown = Math.max(0, stage.passedUpperBound - stage.passed);
}

function parseStageStatus(stageName, body, options = {}) {
  const targets = new Map();
  const failureLines = [];
  const directStageCommand = TEST_PROGRESS_EVIDENCE.directStageTestCommand(options.command);
  const failFastCommand = directStageCommand?.stage === stageName &&
    directStageCommand.failFast;

  for (const line of body.split(/\r?\n/)) {
    if (isTestFailureLine(line)) {
      failureLines.push(line);
    }

    let match = line.match(/^(.+?): running (\d+) tests$/);
    if (match) {
      const target = ensureStageTarget(targets, match[1]);
      Object.assign(target, TEST_PROGRESS_EVIDENCE.targetEvidence({
        passed: 0,
        total: Number.parseInt(match[2], 10),
        status: "running",
        mode: "running",
      }));
      continue;
    }

    match = line.match(/^(.+?): PASS \((\d+)\/(\d+)\)$/);
    if (match) {
      const target = ensureStageTarget(targets, match[1]);
      Object.assign(target, TEST_PROGRESS_EVIDENCE.targetEvidence({
        passed: Number.parseInt(match[2], 10),
        total: Number.parseInt(match[3], 10),
        status: "pass",
      }));
      continue;
    }

    match = line.match(/^(.+?): FAIL \((\d+)\/(\d+)\)$/);
    if (match) {
      const target = ensureStageTarget(targets, match[1]);
      Object.assign(target, TEST_PROGRESS_EVIDENCE.targetEvidence({
        passed: Number.parseInt(match[2], 10),
        total: Number.parseInt(match[3], 10),
        status: "fail",
        mode: failFastCommand ? "fail-fast" : "exact",
      }));
      continue;
    }

    match = line.match(/^(.+?): FAIL after (\d+)\/(\d+) passed$/);
    if (match) {
      const target = ensureStageTarget(targets, match[1]);
      Object.assign(target, TEST_PROGRESS_EVIDENCE.targetEvidence({
        passed: Number.parseInt(match[2], 10),
        total: Number.parseInt(match[3], 10),
        status: "fail",
        mode: "fail-fast",
      }));
    }
  }

  const stageTargets = Array.from(targets.values());
  const aggregate = TEST_PROGRESS_EVIDENCE.aggregateTargetEvidence(stageTargets);
  const timeouts = failureLines.filter((line) => classifyFailureLine(line) === "timeout").length;
  const timeoutExpectations = failureLines.filter(
    (line) => classifyFailureLine(line) === "timeout_expected",
  ).length;
  const targetFailureCount = aggregate.knownFailed;
  const failed = Math.max(failureLines.length, targetFailureCount);
  const hasFailureMarker = failed > 0 || /\bFAIL\b|ERROR:/.test(body);
  const status = stageTargets.some((target) => target.status === "fail") || hasFailureMarker
    ? "fail"
    : stageTargets.length > 0 && stageTargets.every((target) => target.status === "pass")
      ? "pass"
      : "unknown";

  return {
    name: stageName,
    status,
    passed: aggregate.passed,
    passedUpperBound: aggregate.passedUpperBound,
    unknown: aggregate.unknown,
    total: aggregate.total,
    failed,
    timeouts,
    timeoutExpectations,
    targets: stageTargets,
  };
}

function findFirstFailureLine(output) {
  return output.split(/\r?\n/).find(isFailureLine);
}

function isFailureLine(line) {
  return /ERROR:|:\s*FAIL:|(?:compile|compilation|build) failed|TEST FAIL|FAIL after|command failed with exit status|Expected EXIT_|expected EXIT_|got EXIT_|got 124|does not match|timed out|did not time out as expected|exit status mismatch/i.test(line);
}

function isTestFailureLine(line) {
  return /^(?:(?:pa\d+\/|pa\d+\/\.\.\/).+|(?:tests|course|cppgm\.tests)\/.+): /.test(line) &&
    isFailureLine(line);
}

function classifyFailureLine(line) {
  const text = String(line ?? "");
  if (!text) {
    return null;
  }
  if (
    /\bdid not time out as expected\b/i.test(text) ||
    (/\bexpected\s+(?:EXIT_TIMEOUT(?:\s*\(124\))?|124)\b/i.test(text) &&
      !/\bgot\s+(?:EXIT_TIMEOUT(?:\s*\(124\))?|124)\b/i.test(text))
  ) {
    return "timeout_expected";
  }
  if (/\btimed out\b/i.test(text) || /\bgot\s+(?:EXIT_TIMEOUT(?:\s*\(124\))?|124)\b/i.test(text)) {
    return "timeout";
  }
  return null;
}

function ensureStageTarget(targets, targetName) {
  if (!targets.has(targetName)) {
    targets.set(targetName, {
      name: targetName,
      status: "unknown",
      passed: null,
      passedUpperBound: null,
      total: null,
      evidence: "unknown",
    });
  }
  return targets.get(targetName);
}

function buildTestStatusLines(testStatus) {
  if (!testStatus || testStatus.stages.length === 0) {
    return [];
  }

  return [
    `Test status: ${formatTestStatusSummary(testStatus)}`,
    `Stage breakdown: ${formatStageBreakdown(testStatus)}`,
  ];
}

function buildCheckResultLines(phaseStatus) {
  if (!phaseStatus?.checks?.length) {
    return [];
  }
  const lines = [
    `Phase checks (${phaseStatus.phase}): ${formatPhaseCheckResults(phaseStatus)}`,
  ];
  for (const check of phaseStatus.failedRequiredChecks ?? []) {
    if (check.skipped) {
      lines.push(
        `Required check \`${check.name}\` was skipped: ${check.skipReason ?? "dependency did not pass"}`,
      );
      continue;
    }
    lines.push(
      `Required check \`${check.name}\` failed with exit ${check.exitCode}; output: \`${check.outputPath}\``,
    );
  }
  return lines;
}

function formatPendingCheckpoint(value) {
  const pending = normalizePendingCheckpoint(value);
  return pending
    ? `${pending.achievedPassed}/${pending.total} passing from baseline ` +
      `${pending.baselinePassed}/${pending.total}; preserve this result while clearing recovery blockers`
    : "none";
}

function buildModelValidationLines({ testStatus, phaseStatus = null }) {
  const requiredChecks = phaseStatus?.checks?.filter((check) => check.required) ?? [];
  if (requiredChecks.length > 0) {
    return [
      ...requiredChecks.flatMap((check) => buildCheckValidationLines(check, phaseStatus)),
      ...describeGateCommand(buildGateCommand()),
    ];
  }

  const primaryCheck = phaseStatus?.primaryCheck;
  if (primaryCheck?.command) {
    return [`- ${primaryCheck.name}: \`${primaryCheck.command}\``];
  }

  return [`- \`${getTestStatusCommand(testStatus)}\``];
}

function buildFailedRequiredCheckDetailsLines(phaseStatus) {
  const failedChecks = phaseStatus?.failedRequiredChecks ?? [];
  if (failedChecks.length === 0) {
    return [];
  }

  const lines = ["Failed required checks:"];
  for (const check of failedChecks) {
    if (check.skipped) {
      lines.push(`- ${check.name}: skipped; reason: ${check.skipReason ?? "dependency did not pass"}; command: \`${check.command}\``);
      continue;
    }
    const logPath = check.outputPath ? `; log: \`${check.outputPath}\`` : "";
    lines.push(`- ${check.name}: exit ${check.exitCode}; command: \`${check.command}\`${logPath}`);
    if (isPriorStageSubsetCheck(check)) {
      const commands = buildPriorStageSubsetValidationCommands(phaseStatus.stage, phaseStatus.subset);
      if (commands.length > 0) {
        lines.push("  Prior subset commands run by this gate:");
        lines.push(...commands.map((command) => `  - \`${command}\``));
      }
    } else if (isCurrentStageProgressCheck(check)) {
      lines.push(`  ${currentStageProgressValidationDescription(check)}.`);
    }
  }
  return lines;
}

function buildCheckValidationLines(check, phaseStatus) {
  const status = check.skipped ? "SKIPPED" : check.passed ? "pass" : "BLOCKER";
  if (isPriorStageSubsetCheck(check)) {
    const commands = buildPriorStageSubsetValidationCommands(phaseStatus?.stage, phaseStatus?.subset);
    const lines = [
      `- ${check.name} [${status}]: prior same-stage slices before this slice must pass.`,
    ];
    if (!check.passed && check.outputPath) {
      lines.push(`  Failure log: \`${check.outputPath}\``);
    }
    if (commands.length > 0) {
      lines.push("  Command:");
      lines.push(...commands.map((command) => `  - \`${command}\``));
    } else if (check.command) {
      lines.push(`  Gate command: \`${check.command}\``);
    }
    return lines;
  }
  if (isCurrentStageProgressCheck(check)) {
    const progressLines = buildProgressConditionLines(check, phaseStatus);
    const lines = progressLines ?? [
      `- ${check.name} [${status}]: ${currentStageProgressValidationDescription(check)}.`,
    ];
    if (check.skipped) {
      lines.push(`  Skipped because ${check.skipReason ?? "a dependency did not pass"}.`);
    } else if (!check.passed && check.outputPath) {
      lines.push(`  Failure log: \`${check.outputPath}\``);
    }
    return lines;
  }

  const line = check.command
    ? `- ${check.name} [${status}]: \`${check.command}\``
    : `- ${check.name} [${status}]`;
  if (check.skipped) {
    return [line, `  Skipped because ${check.skipReason ?? "a dependency did not pass"}.`];
  }
  return !check.passed && check.outputPath
    ? [line, `  Failure log: \`${check.outputPath}\``]
    : [line];
}

// Turn-start numbers for the progress gate, so the provider's goal grader can
// verify the handoff from the transcript alone.
function buildProgressConditionLines(check, phaseStatus) {
  const stage = normalizeStageName(phaseStatus?.stage);
  if (!stage || check.skipped) {
    return null;
  }
  const { mode, sourceCheckName } = parseCurrentStageProgressOptions(check.command ?? "");
  const checks = phaseStatus?.checks ?? [];
  const source = sourceCheckName
    ? checks.find((candidate) => candidate.name === sourceCheckName)
    : [...checks].reverse().find((candidate) => candidate.testStatus && findTestStatusStage(candidate.testStatus, stage));
  const baseline = stageSnapshot(source?.testStatus ?? phaseStatus?.testStatus, stage);
  if (baseline?.complete) {
    return null;
  }
  return describeProgressCondition({
    checkName: check.name,
    stage,
    mode,
    baseline,
    stageCommand: source?.command ?? null,
    minTurnMinutes: mode === "improve" ? CONFIG.progressPace?.minTurnMinutes ?? null : null,
  });
}

function buildGateCommand() {
  return [
    `RALPH_CONFIG=${shellEscape(CONFIG_PATH)}`,
    shellEscape(process.execPath),
    shellEscape(path.join(RALPH_DIR, "ralph.js")),
    "gate",
  ].join(" ");
}

// `ralph.js gate`: rerun the active phase checks inside a provider turn and
// report Ralph's handoff verdict. Reads Ralph state; writes only to a scratch
// directory under TMPDIR, so it works in the read-only session sandbox.
async function runGateCommand() {
  CONFIG = await loadConfig();
  CONFIG.resourceLimits = { ...(CONFIG.resourceLimits ?? {}), enabled: false };
  PRIVATE_WRITE_LAYOUT = null;
  PROMPT_PARTIALS = await loadPromptPartials();
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "ralph-gate-"));
  STATE_PATH = path.join(CONFIG.stateDir, "state.json");
  TEST_LOG_PATH = path.join(scratch, "last-test.log");
  CHECK_LOG_DIR_PATH = path.join(scratch, "checks");
  EVENTS_DIR_PATH = path.join(scratch, "events");
  LIMIT_WAIT_PATH = path.join(scratch, "limit-wait.json");
  const state = await loadState();
  const phase = resolveActivePhase(state);
  const phaseStatus = await runPhaseChecks(state, phase);
  const stage = normalizeStageName(phaseStatus.stage);
  const progressCheck = phaseStatus.checks.find((check) => isCurrentStageProgressCheck(check) && !check.skipped);
  let progress = null;
  let progressMode = null;
  if (progressCheck && stage) {
    const { mode, sourceCheckName } = parseCurrentStageProgressOptions(progressCheck.command ?? "");
    const source = sourceCheckName
      ? phaseStatus.checks.find((check) => check.name === sourceCheckName)
      : [...phaseStatus.checks].reverse().find((check) => check.testStatus);
    progress = evaluateStageProgress({
      baselineTestStatus: state.lastTestStatus,
      currentTestStatus: source?.testStatus,
      stage,
      mode,
    });
    progressMode = mode;
    if (!progress.baseline || !progress.current) {
      progress = null;
    }
  }
  process.stdout.write(`${formatGateReport({
    runName: CONFIG.runName,
    phase: phase.name,
    stage,
    turnNumber: state.activeTurn?.turnNumber ?? state.turnsCompleted + 1,
    checks: phaseStatus.checks,
    allRequiredPassed: phaseStatus.allRequiredPassed,
    storageBlocked: phaseStatus.storageBlocked ?? null,
    progress,
    progressMode,
    minTurnMinutes: CONFIG.progressPace?.minTurnMinutes ?? null,
    elapsedMinutes: turnElapsedMinutes(state.activeTurn?.startedAt),
    logDir: scratch,
  })}\n`);
  process.exitCode = phaseStatus.allRequiredPassed ? 0 : 1;
}

function isPriorStageSubsetCheck(check) {
  return check?.name === "priorStageSubsetTests" ||
    parseInternalCheckCommand(check?.command ?? "") === "prior-stage-subsets";
}

function isCurrentStageProgressCheck(check) {
  return parseInternalCheckCommand(check?.command ?? "") === "current-stage-progress";
}

function currentStageProgressValidationDescription(check) {
  const mode = parseCurrentStageProgressOptions(check?.command ?? "").mode;
  return mode === "preserve"
    ? "current PA tests must either pass fully or not exceed the turn-start failure count without reducing test coverage; additional passing tests cannot compensate for additional failures; earlier PAs must pass"
    : "current PA tests must either pass fully or reduce the turn-start failure count without reducing test coverage; adding passing tests while retaining every existing failure does not count as checkpoint progress; earlier PAs must pass";
}

function buildPriorStageSubsetValidationCommands(stageName, subsetName) {
  const stage = normalizeStageName(stageName);
  const subset = normalizeTestSubset(subsetName);
  if (!stage || !subset) {
    return [];
  }
  const scopedSubsets = getPriorTestSubsetNames(stage, subset)
    .map((priorSubset) => buildStageScopedTestSubset(stage, priorSubset))
    .filter(Boolean)
    .join(" ");
  return scopedSubsets
    ? [`make test-${stage} GLOB=${shellEscape(scopedSubsets)}`]
    : [];
}

function formatPhaseCheckResults(phaseStatus) {
  return phaseStatus.checks
    .map((check) => {
      const reuse = check.reused ? ", reused" : "";
      const skipped = check.skipped ? ", skipped" : "";
      const status = check.storageBlocked ? "blocked" : check.skipped ? "skip" : check.passed ? "pass" : "fail";
      const exitCode = check.exitCode == null ? "n/a" : check.exitCode;
      return `${check.name} ${status}${reuse}${skipped} (${exitCode})`;
    })
    .join("; ");
}

function formatPhaseChecksForTemplate(phase, stage, subset = null) {
  return getActivePhaseChecks(phase, stage)
    .map((check) => {
      const required = check.required ? "required" : "optional";
      const primary = check.primary ? ", primary" : "";
      const dependsOn = check.dependsOn.length > 0 ? `, after ${check.dependsOn.join(", ")}` : "";
      const command = buildCheckCommandForStage(check, stage, subset);
      const internalCheck = parseInternalCheckCommand(command);
      if (internalCheck === "prior-stage-subsets") {
        return `- ${check.name}: Ralph internal prior same-stage subset gate (${required}${primary}${dependsOn}; not a shell command)`;
      }
      if (internalCheck === "current-stage-progress") {
        const mode = parseCurrentStageProgressOptions(command).mode;
        return `- ${check.name}: Ralph internal current-stage ${mode} gate (${required}${primary}${dependsOn}; not a shell command)`;
      }
      return `- ${check.name}: \`${command}\` (${required}${primary}${dependsOn})`;
    })
    .join("\n");
}

function formatTestStatusSummary(testStatus) {
  if (testStatus?.firstFailureKind === "storage") return testStatus.firstFailureLine;
  if (!testStatus || testStatus.stages.length === 0) {
    return `exit ${testStatus?.exitCode ?? "unknown"}`;
  }

  const parts = [
    `${formatPassingEvidence(testStatus)}/${testStatus.testsTotal} tests passing`,
    `${testStatus.stagesPassed}/${testStatus.stageCount} stages passing`,
  ];
  if (testStatus.targetSubset) {
    parts.push(`target subset: ${testStatus.targetSubset}`);
  }

  if (testStatus.failingStage) {
    parts.push(`first failing stage: ${testStatus.failingStage}`);
  } else if (testStatus.allTestsPassed) {
    parts.push("all tracked stages passing");
  }

  if (testStatus.regressions.length > 0) {
    parts.push(`regressions: ${formatStageList(testStatus.regressions)}`);
  }

  const timeoutSummary = formatTimeoutStatusSummary(testStatus);
  if (timeoutSummary) {
    parts.push(timeoutSummary);
  }

  return parts.join("; ");
}

function formatStageBreakdown(testStatus) {
  return testStatus.stages.map((stage) => formatSingleStageBreakdown(stage)).join("; ");
}

function formatSingleStageBreakdown(stage) {
  const targetSummary = stage.targets
    .map((target) => {
      if (!Number.isFinite(target.total) || target.total <= 0) {
        return `${target.name} ${target.status}`;
      }
      return `${target.name} ${formatPassingEvidence(target)}/${target.total}`;
    })
    .join(", ");
  const stageSummary = hasStageCounts(stage)
    ? `${stage.name} ${formatPassingEvidence(stage)}/${stage.total} ${stage.status}`
    : `${stage.name} ${stage.status}`;
  const failureSummary = Number.isFinite(stage.failed) && stage.failed > 0
    ? `${stage.failed} failing`
    : "";
  const unknownSummary = Number.isFinite(stage.unknown) && stage.unknown > 0
    ? `${stage.unknown} unrun`
    : "";
  const timeoutSummary = formatStageTimeoutSummary(stage);
  const details = [failureSummary, unknownSummary, timeoutSummary, targetSummary]
    .filter(Boolean)
    .join(", ");
  return details ? `${stageSummary} (${details})` : stageSummary;
}

function formatPassingEvidence(value) {
  const lower = Number.isFinite(value?.passed)
    ? value.passed
    : Number.isFinite(value?.testsPassed)
      ? value.testsPassed
      : 0;
  const upper = Number.isFinite(value?.passedUpperBound)
    ? value.passedUpperBound
    : Number.isFinite(value?.testsPassedUpperBound)
      ? value.testsPassedUpperBound
      : lower;
  return upper > lower ? `${lower}-${upper}` : String(lower);
}

function formatTimeoutStatusSummary(testStatus) {
  const timeoutFailures = testStatus?.timeoutFailures ?? 0;
  const timeoutExpectationFailures = testStatus?.timeoutExpectationFailures ?? 0;
  const parts = [];
  if (timeoutFailures > 0) {
    parts.push(formatCount(timeoutFailures, "timeout failure"));
  }
  if (timeoutExpectationFailures > 0) {
    parts.push(formatCount(timeoutExpectationFailures, "timeout expectation mismatch", "timeout expectation mismatches"));
  }
  return parts.join(", ");
}

function formatStageTimeoutSummary(stage) {
  const parts = [];
  if ((stage?.timeouts ?? 0) > 0) {
    parts.push(formatCount(stage.timeouts, "timeout"));
  }
  if ((stage?.timeoutExpectations ?? 0) > 0) {
    parts.push(formatCount(stage.timeoutExpectations, "timeout expectation mismatch", "timeout expectation mismatches"));
  }
  return parts.join(", ");
}

function formatCount(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

function formatFirstBlockerLine(testStatus) {
  if (!testStatus?.firstFailureLine) {
    return "";
  }
  if (testStatus.firstFailureKind === "timeout") {
    return `First reported blocker is a timeout: ${testStatus.firstFailureLine}`;
  }
  if (testStatus.firstFailureKind === "timeout_expected") {
    return `First reported blocker is a timeout expectation mismatch: ${testStatus.firstFailureLine}`;
  }
  return `First reported blocker: ${testStatus.firstFailureLine}`;
}

function buildTimeoutGuidanceLines(testStatus) {
  if (!testStatus) {
    return [];
  }
  if (testStatus.firstFailureKind === "timeout" || (testStatus.timeoutFailures ?? 0) > 0) {
    return [
      "Timeout guidance: tests can run concurrently, so code that barely beats the timeout can still be flaky. Treat this as a root-cause performance or termination bug; redesign inefficient work rather than increasing timeouts, skipping tests, or special-casing inputs.",
    ];
  }
  if (
    testStatus.firstFailureKind === "timeout_expected" ||
    (testStatus.timeoutExpectationFailures ?? 0) > 0
  ) {
    return [
      "Timeout guidance: preserve the expected timeout behavior and fix the semantic/status mismatch rather than bypassing the test.",
    ];
  }
  return [];
}

function formatStageList(stageNames) {
  return stageNames.map((stage) => `\`${stage}\``).join(", ");
}

function trimmedOutput(output) {
  if (output.length <= CONFIG.outputTailChars) {
    return output;
  }

  return [
    `[output truncated to last ${CONFIG.outputTailChars} characters]`,
    output.slice(-CONFIG.outputTailChars),
  ].join("\n");
}

async function consumeStopAfterTurnRequest() {
  const stopPath = path.join(CONFIG.stateDir, "stop-after-turn");
  try {
    await fs.unlink(stopPath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function installProcessSignalHandlers() {
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      if (shutdownInProgress) {
        return;
      }
      shutdownInProgress = true;
      const exitCode = signal === "SIGINT" ? 130 : 143;
      if (ACTIVE_CHILD_PROCESSES.size > 0) {
        process.stderr.write(
          `Ralph received ${signal}; terminating ${ACTIVE_CHILD_PROCESSES.size} child process(es).\n`,
        );
      }
      for (const child of [...ACTIVE_CHILD_PROCESSES]) {
        terminateChildProcess(child, "SIGTERM");
        void cleanupChildResourceScope(child).catch((error) => {
          process.stderr.write(`${formatErrorMessage(error)}\n`);
        });
      }
      const timer = setTimeout(() => {
        for (const child of [...ACTIVE_CHILD_PROCESSES]) {
          terminateChildProcess(child, "SIGKILL");
        }
        process.exit(exitCode);
      }, 1500);
      timer.unref?.();
      if (ACTIVE_CHILD_PROCESSES.size === 0) {
        process.exit(exitCode);
      }
    });
  }
}

function spawnTracked(command, args, options = {}) {
  const {
    isolateSession,
    isolationProvider,
    isolationWritableDirs,
    isolationFdFiles,
    limitResources,
    ...spawnOptions
  } = options;
  let spawnCommand = command;
  let spawnArgs = args;
  let resourceScopeUnit = null;
  if (isolateSession && sessionIsolationEnabled()) {
    const wrapped = buildSessionIsolationSpawn(
      command,
      args,
      spawnOptions,
      isolationWritableDirs,
      isolationFdFiles,
      isolationProvider,
    );
    spawnCommand = wrapped.command;
    spawnArgs = wrapped.args;
  }
  // Apply the memory cgroup as the OUTERMOST wrapper so it contains the agent
  // and every descendant (bwrap, the provider CLI, and its tool subcommands).
  if (limitResources && resourceLimitsEnabled()) {
    const wrapped = buildResourceLimitedSpawn(spawnCommand, spawnArgs);
    spawnCommand = wrapped.command;
    spawnArgs = wrapped.args;
    resourceScopeUnit = wrapped.unitName;
  }
  const child = spawn(spawnCommand, spawnArgs, {
    ...spawnOptions,
    detached: process.platform !== "win32",
  });
  if (resourceScopeUnit) {
    child[RESOURCE_SCOPE_UNIT] = resourceScopeUnit;
  }
  ACTIVE_CHILD_PROCESSES.add(child);
  const remove = () => {
    void cleanupChildResourceScope(child)
      .catch((error) => {
        log(formatErrorMessage(error));
      })
      .finally(() => {
        ACTIVE_CHILD_PROCESSES.delete(child);
      });
  };
  child.once("exit", remove);
  child.once("error", remove);
  return child;
}

function sessionIsolationEnabled() {
  return process.platform !== "win32" &&
    CONFIG?.sessionIsolation?.enabled === true;
}

function buildSessionIsolationSpawn(command, args, options, writableDirs = [], fdFiles = [], provider = null) {
  const isolation = CONFIG?.sessionIsolation ?? DEFAULT_CONFIG.sessionIsolation;
  const providerDirectories = provider ? providerStateDirectories(provider) : [];
  return buildIsolationSpawn(command, args, {
    isolation,
    cwd: options.cwd || process.cwd(),
    writableDirectories: isolation.privateWriteDir
      ? uniqueExistingishPaths([CONFIG.workdir, ...CONFIG.additionalDirectories, ...writableDirs])
      : sessionIsolationWritableDirs([...writableDirs, ...(provider === "agy" ? providerDirectories : [])]),
    providerDirectories,
    privateWriteSettings: { workdir: CONFIG.workdir, stateDir: CONFIG.stateDir },
    fdFiles,
  });
}

function providerStateDirectories(provider = null) {
  const home = os.homedir();
  return uniqueExistingishPaths([
    ...(!provider || provider === "codex" || provider === "unreal" || provider === "strands" ? [CODEX_DIR] : []),
    ...(!provider || provider === "unreal" ? [CONFIG?.unrealStateDir] : []),
    ...(!provider || provider === "strands" ? [CONFIG?.strandsStateDir] : []),
    ...(!provider || provider === "unreal" || provider === "strands" ? [process.env.OPENAI_CODEX_AUTH_FILE] : []),
    ...(!provider || provider === "claude"
      ? [process.env.CLAUDE_CONFIG_DIR || path.join(home, ".claude"), path.join(home, ".claude.json")] : []),
    ...(!provider || provider === "agy" ? agyStateDirectories(home) : []),
  ]);
}

function agyStateDirectories(home) {
  return [
    path.join(home, ".gemini", "antigravity-cli"),
    path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, ".config"), "antigravity"),
  ];
}

function sessionIsolationWritableDirs(extraDirs = []) {
  const home = os.homedir();
  return uniqueExistingishPaths([
    CONFIG?.workdir,
    CONFIG?.stateDir,
    ...(CONFIG?.additionalDirectories ?? []),
    ...extraDirs,
    CODEX_DIR,
    path.join(home, ".codex"),
    path.join(home, ".claude"),
    path.join(home, ".claude.json"),
    path.join(home, ".cache"),
    CONFIG?.antigravitySaveDir,
    CONFIG?.antigravityAppDataDir,
  ]);
}

function uniqueExistingishPaths(paths) {
  const out = [];
  const seen = new Set();
  for (const value of paths) {
    if (!value) {
      continue;
    }
    const resolved = path.resolve(String(value));
    if (seen.has(resolved)) {
      continue;
    }
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

let RESOURCE_LIMITS_AVAILABILITY = null;

function resourceLimitsConfig() {
  return CONFIG?.resourceLimits ?? DEFAULT_CONFIG.resourceLimits;
}

function resourceLimitsEnabled() {
  if (process.platform !== "win32" && resourceLimitsConfig()?.enabled === true) {
    return resourceLimitsAvailable();
  }
  return false;
}

// systemd-run --user needs the per-user systemd manager reachable over the
// session/runtime D-Bus. In detached contexts (some cron/CI shells) that bus is
// absent, so probe once and fall back to an unbounded spawn instead of failing.
function resourceLimitsAvailable() {
  if (RESOURCE_LIMITS_AVAILABILITY !== null) {
    return RESOURCE_LIMITS_AVAILABILITY;
  }
  const backend = resourceLimitsConfig()?.backend ?? "systemd-run";
  if (backend !== "systemd-run") {
    RESOURCE_LIMITS_AVAILABILITY = false;
    log(`Resource limits disabled: unsupported backend "${backend}".`);
    return false;
  }
  const runtimeDir = process.env.XDG_RUNTIME_DIR;
  const hasBus =
    Boolean(process.env.DBUS_SESSION_BUS_ADDRESS) ||
    (Boolean(runtimeDir) && existsSync(path.join(runtimeDir, "bus")));
  const hasBinary = existsBinaryOnPath("systemd-run");
  const hasSystemctl = existsBinaryOnPath("systemctl");
  RESOURCE_LIMITS_AVAILABILITY = hasBus && hasBinary && hasSystemctl;
  if (!RESOURCE_LIMITS_AVAILABILITY) {
    log(
      "Resource limits requested but unavailable " +
        `(systemd-run present: ${hasBinary}, systemctl present: ${hasSystemctl}, ` +
        `user bus present: ${hasBus}); ` +
        "agent turns will run without a memory cgroup.",
    );
  }
  return RESOURCE_LIMITS_AVAILABILITY;
}

function existsBinaryOnPath(name) {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  return dirs.some((dir) => existsSync(path.join(dir, name)));
}

// A SIGKILL is the signature of an OOM kill (the cgroup-local killer chose the
// agent process rather than one of its subcommands). It can surface two ways:
// directly as signal "SIGKILL" (agent spawned bare), or as exit code 137
// (128 + SIGKILL) when a wrapper such as systemd-run/bwrap caught the kill and
// re-reported it as its own exit status. Tag the error either way so the main
// loop can recover by resuming the thread with a note instead of crashing.
function agentExitError(message, signal, code = null) {
  const error = new Error(message);
  error.killedBySignal = signal ?? null;
  error.exitCode = code ?? null;
  error.likelyOom = signal === "SIGKILL" || code === 137;
  return error;
}

function buildResourceLimitedSpawn(command, args) {
  return buildSystemdScopeSpawn(command, args, resourceLimitsConfig());
}

function cleanupChildResourceScope(child) {
  const unitName = child?.[RESOURCE_SCOPE_UNIT];
  if (!unitName) {
    return Promise.resolve({ status: "absent" });
  }
  if (!child[RESOURCE_SCOPE_CLEANUP]) {
    child[RESOURCE_SCOPE_CLEANUP] = stopSystemdScope(unitName, {
      timeoutMs: Math.max(
        10_000,
        Number(resourceLimitsConfig()?.cleanupTimeoutSec ?? 2) * 1000 + 5_000,
      ),
    });
    // The exit hook performs best-effort cleanup even when a caller does not
    // await it. Attach a handler immediately while preserving rejection for
    // lifecycle paths that do await the original promise.
    child[RESOURCE_SCOPE_CLEANUP].catch(() => {});
  }
  return child[RESOURCE_SCOPE_CLEANUP];
}

function terminateChildProcess(child, signal = "SIGTERM") {
  if (!child || child.exitCode != null || child.signalCode != null) {
    return;
  }
  try {
    if (process.platform !== "win32" && child.pid) {
      process.kill(-child.pid, signal);
      return;
    }
  } catch (error) {
    if (error?.code === "ESRCH") {
      return;
    }
  }
  try {
    child.kill(signal);
  } catch (_) {
    // The process may have exited between the status check and the signal.
  }
}

async function runCommand(command, cwd, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnTracked("bash", ["-o", "pipefail", "-lc", command], {
      cwd,
      env: PRIVATE_WRITE_LAYOUT ? {
        ...process.env,
        TMPDIR: PRIVATE_WRITE_LAYOUT.tmp,
        TMP: PRIVATE_WRITE_LAYOUT.tmp,
        TEMP: PRIVATE_WRITE_LAYOUT.tmp,
        XDG_CACHE_HOME: PRIVATE_WRITE_LAYOUT.cache,
        RALPH_WRITE_DIR: PRIVATE_WRITE_LAYOUT.root,
        RALPH_ARTIFACT_DIR: PRIVATE_WRITE_LAYOUT.artifacts,
      } : process.env,
      stdio: ["ignore", "pipe", "pipe"],
      limitResources: options.limitResources === true,
      // Verification can generate as much scratch data as the agent itself.
      // Keep legacy checks unwrapped; private-write checks share the same cap.
      isolateSession: Boolean(PRIVATE_WRITE_LAYOUT && options.limitResources),
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    let settled = false;
    const settle = async (error, code = null) => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        await cleanupChildResourceScope(child);
        if (error) {
          reject(error);
        } else {
          resolve({
            exitCode: code ?? 1,
            output: combineOutput(stdout, stderr),
          });
        }
      } catch (cleanupError) {
        reject(cleanupError);
      }
    };
    child.on("error", (error) => void settle(error));
    child.on("close", (code) => void settle(null, code));
  });
}

async function autoCommitPassingChanges({ phase, phaseStatus, gitStatus }) {
  const target = formatTargetLabel(phaseStatus.stage, phaseStatus.subset);
  const message = `Ralph ${phase.name} ${target}`;
  log(`Auto-committing dirty worktree after passing checks: ${previewText(gitStatus.output)}`);
  const result = await runCommand(
    `git add -A && git commit -m ${shellEscape(message)}`,
    CONFIG.workdir,
  );
  if (result.exitCode !== 0) {
    throw new Error(`Auto-commit failed: ${trimmedOutput(result.output)}`);
  }
  log(`Auto-commit created: ${previewText(result.output)}`);
  try {
    await pushCurrentBranch(CONFIG.workdir);
  } catch (error) {
    log(`Failed to push auto-commit: ${formatErrorMessage(error)}`);
  }
  return getGitStatus(CONFIG.workdir);
}

function isRustGMRun() {
  return ["rustgm", "rustgm-cargo", "rustgm-capstone"].includes(CONFIG.assignmentLayout);
}

async function rustGMStorageStatus() {
  const adapter = shellEscape(path.join(RALPH_DIR, "scripts/rustgm-check.py"));
  const probe = await runCommand(`python3 -B ${adapter} storage`, CONFIG.workdir, { limitResources: true });
  if (probe.exitCode !== 0) throw new Error(`Cannot read the RustGM storage reserve. ${probe.output}`);
  return JSON.parse(probe.output);
}

async function rustGMStorageInstructions(recovery) {
  const space = await rustGMStorageStatus();
  if (!space) return ""; // Older export without a storage guard.
  const { freeGiB, reserveGiB } = space;
  const available = freeGiB - reserveGiB;
  return [
    `The RustGM grader requires ${reserveGiB} GiB free on the checkout filesystem. ` +
      `This turn started with ${freeGiB.toFixed(2)} GiB free ` +
      `(${Math.abs(available).toFixed(2)} GiB ${available < 0 ? "below" : "above"} the reserve).`,
    "Leave room above the reserve for verification. Reclaim obsolete scratch and rebuildable caches " +
      "on your own drive as needed. Preserve source, pinned inputs, active work and failure evidence. " +
      "Keep the reserve in effect.",
    ...(recovery ? [] : ["Run `python3 scripts/storage.py check` before large builds and again before handoff. " +
      "If the guard blocks a command you run, clear space and retry it before interpreting results."]),
  ].join(" ");
}

function storageRecoveryTask(reason, phaseStatus) {
  return [
    `Free build space for ${phaseStatus.phase} on ${phaseStatus.stage}. ${reason}.`,
    "This turn is for storage cleanup only. Leave the compiler, tests, notes and tracked files unchanged.",
    "Confirm that `python3 scripts/storage.py check` passes and report free space before and after cleanup.",
    "Ralph will retry the interrupted checks. No assignment repair or commit is required.",
  ].join("\n");
}

async function runPhaseChecks(state, phase, reuse = null) {
  const stage = resolveActiveTestStage(state);
  const subset = resolveActiveTestSubset(state, stage);
  const sliceInfo = buildSliceInfo(stage, subset);
  const checks = getActivePhaseChecks(phase, stage);
  if (checks.length === 0) {
    throw new Error(`No checks apply to phase ${phase.name} for ${stage ?? "unknown stage"}`);
  }
  const results = [];
  let primaryTestStatus = null;
  const baselineTestStatus = state.lastTestStatus;
  const pendingCheckpoint = pendingCheckpointForTarget(state.pendingCheckpoint, {
    phase: phase.name,
    stage,
    subset,
  });
  let previousTestStatus = baselineTestStatus;
  const resultsByName = new Map();

  for (const check of checks) {
    const context = buildCheckCommandContext(check, stage, subset);
    const failedDependencies = check.dependsOn.filter((name) => {
      const dependency = resultsByName.get(name);
      return !dependency || !dependency.passed;
    });
    if (failedDependencies.length > 0) {
      const dependencyList = failedDependencies.join(", ");
      log(`Skipping ${phase.name} check ${check.name}; dependency check(s) did not pass: ${dependencyList}`);
      const result = {
        name: check.name,
        kind: check.kind,
        required: check.required,
        primary: check.primary,
        dependsOn: check.dependsOn,
        command: context.command,
        commandTemplate: context.template,
        internalCheck: context.internalCheck,
        usesStageTemplate: context.usesStageTemplate,
        usesSubsetTemplate: context.usesSubsetTemplate,
        targetStage: context.stage,
        targetSubset: context.subset,
        exitCode: null,
        passed: false,
        skipped: true,
        skipReason: `dependency check(s) did not pass: ${dependencyList}`,
        outputPath: null,
        outputPreview: "",
      };
      if (check.primary || !primaryTestStatus) {
        primaryTestStatus = buildGenericTestStatus(result, stage, subset);
      }
      results.push(result);
      resultsByName.set(check.name, result);
      continue;
    }

    const reusable = getReusablePhaseCheckResult(reuse, phase, check, context);
    if (reusable) {
      log(`Reusing ${phase.name} check ${check.name} from ${reusable.fromPhase}: ${context.command}`);
      const result = clonePhaseCheckResultForReuse(reusable, check, context);
      if (result.testStatus) {
        previousTestStatus = result.testStatus;
        if (check.primary || !primaryTestStatus) {
          primaryTestStatus = result.testStatus;
        }
      }
      results.push(result);
      resultsByName.set(check.name, result);
      continue;
    }

    log(`Running ${phase.name} check ${check.name}: ${context.command}`);
    const { run, testStatus, retryAttempts } = await runCheckWithTimeoutRetries({
      phase,
      check,
      context,
      previousTestStatus,
      baselineTestStatus,
      pendingCheckpoint,
      targetSubset: subset,
      resultsByName,
    });
    const outputPath = await writeCheckLog(check.name, run.output);
    // Only the adapter's dedicated exit code AND diagnostic denote a refusal.
    // Earlier successful checks cannot supply a grade for this incomplete run.
    const storageBlocked = isRustGMRun() && run.exitCode === 75 &&
      run.output.match(/^RustGM storage blocked pa\d+\/[\w-]+: [\d.]+ GiB free, [\d.]+ GiB required$/m)?.[0];
    if (storageBlocked) {
      const blocked = {
        name: check.name, kind: check.kind, command: context.command, commandTemplate: context.template,
        targetStage: stage, targetSubset: subset, exitCode: run.exitCode, passed: false,
        required: check.required, primary: check.primary, outputPath, outputPreview: storageBlocked, storageBlocked,
      };
      const status = { ...buildGenericTestStatus(blocked, stage, subset),
        testsTotal: 0, firstFailureKind: "storage", firstFailureLine: storageBlocked };
      await fs.writeFile(TEST_LOG_PATH, run.output, "utf8");
      return {
        phase: phase.name, stage, subset, ...sliceInfo, storageBlocked, pendingCheckpoint,
        checks: [...results, blocked], primaryCheck: blocked, testStatus: status,
        failedRequiredChecks: [blocked], allRequiredPassed: false,
      };
    }
    const resultPassed = check.kind === "test"
      ? testCheckPassed({ check, context, run, testStatus })
      : run.exitCode === 0;
    const result = {
      name: check.name,
      kind: check.kind,
      required: check.required,
      primary: check.primary,
      dependsOn: check.dependsOn,
      command: context.command,
      commandTemplate: context.template,
      internalCheck: context.internalCheck,
      usesStageTemplate: context.usesStageTemplate,
      usesSubsetTemplate: context.usesSubsetTemplate,
      targetStage: context.stage,
      targetSubset: context.subset,
      exitCode: run.exitCode,
      passed: resultPassed,
      outputPath,
      outputPreview: previewText(run.output),
    };
    if (retryAttempts > 0) {
      result.retryAttempts = retryAttempts;
    }

    if (testStatus) {
      result.testStatus = testStatus;
      previousTestStatus = testStatus;
      if (check.primary || !primaryTestStatus) {
        primaryTestStatus = testStatus;
        await fs.writeFile(TEST_LOG_PATH, run.output, "utf8");
      }
    }

    results.push(result);
    resultsByName.set(check.name, result);
    if (shutdownInProgress) {
      throw new Error("Ralph shutdown requested while running phase checks");
    }
  }

  const required = results.filter((result) => result.required);
  const failedRequired = required.filter((result) => !result.passed);
  const primaryCheck = results.find((result) => result.primary) ?? results[0] ?? null;
  return {
    phase: phase.name,
    stage,
    subset,
    ...sliceInfo,
    checks: results,
    primaryCheck,
    testStatus: primaryTestStatus ?? buildGenericTestStatus(primaryCheck, stage, subset),
    allRequiredPassed: failedRequired.length === 0,
    failedRequiredChecks: failedRequired,
    pendingCheckpoint,
  };
}

async function cleanWorktreeHead() {
  const status = await runCommand(
    "git status --porcelain=v2 --branch --no-ahead-behind --untracked-files=normal", CONFIG.workdir,
  );
  if (status.exitCode !== 0 || /^(?!# ).+/m.test(status.output)) return null;
  return status.output.match(/^# branch\.oid ([a-f0-9]+)$/m)?.[1] ?? null;
}

async function reuseInterruptedFailure({ head, record }, state, phase) {
  const expected = buildPhaseCheckExpectation(state, phase);
  if (!isCompatiblePhaseStatusRecord(record, expected) || await cleanWorktreeHead() !== head) return null;
  if (isRustGMRun()) {
    const space = await rustGMStorageStatus();
    if (space && space.freeGiB < space.reserveGiB) return null;
  }
  const status = buildReusedPhaseStatusFromRecord(record, expected, "interrupted-turn");
  if (status.allRequiredPassed) return null;
  log(`Reusing failed checks from interrupted turn ${record.turnNumber} at unchanged HEAD ${head}.`);
  return status;
}

async function reuseLatestPhaseChecksFromEventLog({ state, phase, threadId, resumeTurnNumber = null }) {
  const expectation = buildPhaseCheckExpectation(state, phase);
  const eventLogPaths = await getEventLogPathsForCheckReuse(state, threadId);
  if (eventLogPaths.length === 0) {
    throw new Error("--reuse-last-checks requested, but no event log files were found");
  }

  for (const eventLogPath of eventLogPaths) {
    const record = await findLatestMatchingJsonlRecord(eventLogPath, (candidate) =>
      isCompatiblePhaseStatusRecord(candidate, expectation) &&
      (resumeTurnNumber == null || (candidate.turnNumber === resumeTurnNumber &&
        candidate.event?.action === "turn-start" && candidate.threadId === threadId)));
    if (!record) {
      continue;
    }

    const phaseStatus = buildReusedPhaseStatusFromRecord(record, expectation);
    const source = [
      record.recordedAt ?? "unknown time",
      Number.isInteger(record.turnNumber) ? `turn ${record.turnNumber}` : null,
      record.event?.action ? `action ${record.event.action}` : null,
    ].filter(Boolean).join(", ");
    log(
      `Reusing phase checks for ${phase.name} ${formatTargetLabel(expectation.stage, expectation.subset)} ` +
        `from ${path.basename(eventLogPath)} (${source}).`,
    );
    return phaseStatus;
  }

  const expectedChecks = expectation.entries.map((entry) => entry.context.command).join("; ");
  throw new Error(
    "--reuse-last-checks requested, but no compatible phase-status event was found for " +
      `${phase.name} ${formatTargetLabel(expectation.stage, expectation.subset)}. ` +
      `Expected checks: ${expectedChecks}`,
  );
}

function buildPhaseCheckExpectation(state, phase) {
  const stage = resolveActiveTestStage(state);
  const subset = resolveActiveTestSubset(state, stage);
  const checks = getActivePhaseChecks(phase, stage);
  if (checks.length === 0) {
    throw new Error(`No checks apply to phase ${phase.name} for ${stage ?? "unknown stage"}`);
  }
  return {
    phaseName: phase.name,
    stage,
    subset,
    sliceInfo: buildSliceInfo(stage, subset),
    entries: checks.map((check) => {
      const context = buildCheckCommandContext(check, stage, subset);
      return {
        check,
        context,
        key: phaseCheckReuseKeyFromContext(check, context),
      };
    }),
  };
}

async function getEventLogPathsForCheckReuse(state, threadId) {
  const paths = [];
  const seen = new Set();
  const addPath = (filePath) => {
    if (!filePath || seen.has(filePath)) {
      return;
    }
    seen.add(filePath);
    paths.push(filePath);
  };

  addPath(buildEventLogPath(threadId));
  addPath(state?.eventLogPath);

  let entries = [];
  try {
    const names = (await fs.readdir(EVENTS_DIR_PATH)).filter((name) => name.endsWith(".jsonl"));
    entries = await Promise.all(
      names.map(async (name) => {
        const filePath = path.join(EVENTS_DIR_PATH, name);
        return { filePath, mtimeMs: (await fs.stat(filePath)).mtimeMs };
      }),
    );
  } catch (error) {
    if (error?.code !== "ENOENT") {
      throw error;
    }
  }

  entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const entry of entries) {
    addPath(entry.filePath);
  }
  return paths;
}

function isCompatiblePhaseStatusRecord(record, expectation) {
  const event = record?.event;
  if (record?.eventType !== "ralph.phase-status" && event?.type !== "ralph.phase-status") {
    return false;
  }
  const phaseStatus = event?.phaseStatus;
  if (!phaseStatusMatchesExpectation(phaseStatus, expectation)) {
    return false;
  }
  return true;
}

function phaseStatusMatchesExpectation(phaseStatus, expectation) {
  if (!phaseStatus || typeof phaseStatus !== "object") {
    return false;
  }
  if (phaseStatus.phase !== expectation.phaseName) {
    return false;
  }
  if ((normalizeStageName(phaseStatus.stage) ?? null) !== (expectation.stage ?? null)) {
    return false;
  }
  if ((normalizeTestSubset(phaseStatus.subset) ?? null) !== (expectation.subset ?? null)) {
    return false;
  }

  const resultsByKey = buildPhaseCheckResultMap(phaseStatus);
  return expectation.entries.every((entry) => resultsByKey.has(entry.key));
}

function buildPhaseCheckResultMap(phaseStatus) {
  const resultsByKey = new Map();
  for (const result of phaseStatus?.checks ?? []) {
    resultsByKey.set(phaseCheckReuseKeyFromResult(result), result);
  }
  return resultsByKey;
}

function buildReusedPhaseStatusFromRecord(record, expectation, reason = "--reuse-last-checks") {
  const sourcePhaseStatus = record.event.phaseStatus;
  const sourceResultsByKey = buildPhaseCheckResultMap(sourcePhaseStatus);
  const results = [];
  let primaryTestStatus = null;

  for (const entry of expectation.entries) {
    const sourceResult = sourceResultsByKey.get(entry.key);
    const result = clonePhaseCheckResultForReuse(
      { fromPhase: sourcePhaseStatus.phase, result: sourceResult },
      entry.check,
      entry.context,
    );
    result.reusedFromTurnNumber = Number.isInteger(record.turnNumber) ? record.turnNumber : null;
    result.reusedFromAction = record.event?.action ?? null;
    result.reusedFromRecordedAt = record.recordedAt ?? null;
    result.reuseReason = reason;
    if (result.testStatus && (entry.check.primary || !primaryTestStatus)) {
      primaryTestStatus = result.testStatus;
    }
    results.push(result);
  }

  const required = results.filter((result) => result.required);
  const failedRequired = required.filter((result) => !result.passed);
  const primaryCheck = results.find((result) => result.primary) ?? results[0] ?? null;
  return {
    phase: expectation.phaseName,
    stage: expectation.stage,
    subset: expectation.subset,
    ...expectation.sliceInfo,
    checks: results,
    primaryCheck,
    testStatus:
      primaryTestStatus ??
      sourcePhaseStatus.testStatus ??
      buildGenericTestStatus(primaryCheck, expectation.stage, expectation.subset),
    allRequiredPassed: failedRequired.length === 0,
    failedRequiredChecks: failedRequired,
    checksReusedFrom: {
      eventLogAction: record.event?.action ?? null,
      recordedAt: record.recordedAt ?? null,
      turnNumber: Number.isInteger(record.turnNumber) ? record.turnNumber : null,
    },
  };
}

async function findLatestMatchingJsonlRecord(filePath, predicate) {
  let handle;
  try {
    handle = await fs.open(filePath, "r");
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }

  try {
    const stat = await handle.stat();
    let position = stat.size;
    let partialLine = "";
    const chunkSize = 1024 * 1024;

    while (position > 0) {
      const length = Math.min(chunkSize, position);
      position -= length;
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, position);
      const text = buffer.toString("utf8") + partialLine;
      const lines = text.split(/\r?\n/);
      partialLine = lines.shift() ?? "";

      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const record = parseJsonlRecord(lines[index]);
        if (record && predicate(record)) {
          return record;
        }
      }
    }

    const record = parseJsonlRecord(partialLine);
    return record && predicate(record) ? record : null;
  } finally {
    await handle.close();
  }
}

function parseJsonlRecord(line) {
  const trimmed = line.trim();
  if (!trimmed) {
    return null;
  }
  try {
    return JSON.parse(trimmed);
  } catch (_) {
    return null;
  }
}

function buildPhaseCheckReuse(phaseStatus, nextPhase) {
  if (!phaseStatus?.checks?.length || !nextPhase?.name) {
    return null;
  }

  const resultsByKey = new Map();
  for (const result of phaseStatus.checks) {
    if (!result?.passed) {
      continue;
    }
    resultsByKey.set(phaseCheckReuseKeyFromResult(result), result);
  }

  if (resultsByKey.size === 0) {
    return null;
  }

  return {
    fromPhase: phaseStatus.phase,
    toPhase: nextPhase.name,
    stage: phaseStatus.stage ?? null,
    subset: phaseStatus.subset ?? null,
    resultsByKey,
  };
}

function getReusablePhaseCheckResult(reuse, phase, check, context) {
  if (!reuse || reuse.toPhase !== phase?.name) {
    return null;
  }
  if ((reuse.stage ?? null) !== (context.stage ?? null) ||
      (reuse.subset ?? null) !== (context.subset ?? null)) {
    return null;
  }
  const result = reuse.resultsByKey.get(phaseCheckReuseKeyFromContext(check, context));
  if (!result) {
    return null;
  }
  if (check.primary && !result.testStatus) {
    return null;
  }
  return {
    fromPhase: reuse.fromPhase,
    result,
  };
}

function phaseCheckReuseKeyFromContext(check, context) {
  return JSON.stringify({
    command: context.command,
    internalCheck: context.internalCheck ?? null,
    kind: check.kind ?? null,
    targetStage: context.stage ?? null,
    targetSubset: context.subset ?? null,
  });
}

function phaseCheckReuseKeyFromResult(result) {
  return JSON.stringify({
    command: result.command,
    internalCheck: result.internalCheck ?? null,
    kind: result.kind ?? null,
    targetStage: result.targetStage ?? null,
    targetSubset: result.targetSubset ?? null,
  });
}

function clonePhaseCheckResultForReuse(reusable, check, context) {
  const result = cloneJson(reusable.result);
  return {
    ...result,
    name: check.name,
    kind: check.kind,
    required: check.required,
    primary: check.primary,
    dependsOn: check.dependsOn,
    command: context.command,
    commandTemplate: context.template,
    internalCheck: context.internalCheck,
    usesStageTemplate: context.usesStageTemplate,
    usesSubsetTemplate: context.usesSubsetTemplate,
    targetStage: context.stage,
    targetSubset: context.subset,
    reused: true,
    reusedFromPhase: reusable.fromPhase,
  };
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

async function runCheckWithTimeoutRetries({
  phase,
  check,
  context,
  previousTestStatus,
  baselineTestStatus,
  pendingCheckpoint,
  targetSubset,
  resultsByName,
}) {
  let retryAttempts = 0;
  await removeDevBuildLockBeforeTestCheck(check);
  let run = await runCheckCommand(context, {
    baselineTestStatus,
    pendingCheckpoint,
    phaseName: phase.name,
    targetSubset,
    resultsByName,
  });
  let testStatus = analyzeCheckTestStatus(check, context, run, previousTestStatus);

  while (shouldRetryTimeoutOnlyCheck({ check, run, testStatus, retryAttempts })) {
    retryAttempts += 1;
    log(
      `Retrying ${phase.name} check ${check.name} after timeout-only failure ` +
        `(${retryAttempts}/${CONFIG.testTimeoutRetries}): ${formatTestStatusSummary(testStatus)}`,
    );
    await removeDevBuildLockBeforeTestCheck(check);
    run = await runCheckCommand(context, {
      baselineTestStatus,
      pendingCheckpoint,
      phaseName: phase.name,
      targetSubset,
      resultsByName,
    });
    testStatus = analyzeCheckTestStatus(check, context, run, previousTestStatus);
  }

  return { run, testStatus, retryAttempts };
}

async function removeDevBuildLockBeforeTestCheck(check) {
  if (check.kind !== "test") {
    return;
  }

  const lockPath = path.join(CONFIG.workdir, "obj", ".dev-build.lock");
  let stat;
  try {
    stat = await fs.lstat(lockPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return;
    }
    throw error;
  }

  try {
    if (stat.isDirectory()) {
      await fs.rmdir(lockPath);
    } else {
      await fs.rm(lockPath, { force: true });
    }
    log(`Removed stale dev build lock before test check: ${lockPath}`);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return;
    }
    if (error?.code === "ENOTEMPTY" || error?.code === "EEXIST") {
      log(`Dev build lock is not empty; leaving it in place: ${lockPath}`);
      return;
    }
    throw error;
  }
}

async function runCheckCommand(context, checkState = {}) {
  return context.internalCheck
    ? runInternalCheck(context, checkState)
    : runCommand(context.command, CONFIG.workdir, { limitResources: true });
}

function testCheckPassed({ run, testStatus }) {
  if (run.exitCode !== 0) {
    return false;
  }
  if (!testStatus) {
    return false;
  }
  if (testStatus.allTestsPassed !== true) {
    return false;
  }
  return hasTrustworthyTestCompletionEvidence(testStatus);
}

function hasTrustworthyTestCompletionEvidence(testStatus) {
  if (testStatus.hasReportSummary && testStatus.reportSummaryHasCounts) {
    return true;
  }
  if (testStatus.hasReportSummary && testStatus.testsTotal === 0 && testStatus.testsPassed === 0) {
    return true;
  }
  const stages = Array.isArray(testStatus.stages) ? testStatus.stages : [];
  return stages.length > 0 &&
    stages.every((stage) =>
      stage?.status === "pass" &&
      hasStageCounts(stage) &&
      stage.passed === stage.total &&
      (stage.targets?.length ?? 0) > 0
    );
}

function analyzeCheckTestStatus(check, context, run, previousTestStatus) {
  if (check.kind !== "test") {
    if (!check.primary) {
      return null;
    }
    return buildGenericTestStatus({
      name: check.name,
      command: context.command,
      commandTemplate: context.template,
      usesStageTemplate: context.usesStageTemplate,
      usesSubsetTemplate: context.usesSubsetTemplate,
      exitCode: run.exitCode,
      passed: run.exitCode === 0,
    }, context.stage, context.subset);
  }
  return analyzeTestProgress(run.output, previousTestStatus, {
    command: context.command,
    commandTemplate: context.template,
    exitCode: run.exitCode,
    targetStage: context.stage,
    targetSubset: context.subset,
    usesStageTemplate: context.usesStageTemplate,
    usesSubsetTemplate: context.usesSubsetTemplate,
  });
}

function shouldRetryTimeoutOnlyCheck({ check, run, testStatus, retryAttempts }) {
  if (!CONFIG.testTimeoutRetries || retryAttempts >= CONFIG.testTimeoutRetries) {
    return false;
  }
  if (check.kind !== "test" || run.exitCode === 0) {
    return false;
  }
  return isTimeoutOnlyTestFailure(testStatus);
}

function isTimeoutOnlyTestFailure(testStatus) {
  const timeoutFailures = testStatus?.timeoutFailures ?? 0;
  if (timeoutFailures <= 0 || (testStatus?.timeoutExpectationFailures ?? 0) > 0) {
    return false;
  }
  const failedTests = countFailedTests(testStatus);
  return failedTests > 0 && failedTests <= timeoutFailures;
}

function countFailedTests(testStatus) {
  if (!testStatus?.stages?.length) {
    const total = testStatus?.testsTotal ?? 0;
    const passed = testStatus?.testsPassed ?? 0;
    return Math.max(0, total - passed);
  }
  return testStatus.stages.reduce((sum, stage) => sum + Math.max(0, stage.failed ?? 0), 0);
}

async function writeCheckLog(checkName, output) {
  await fs.mkdir(CHECK_LOG_DIR_PATH, { recursive: true });
  const safeName = sanitizeIdentifier(checkName, "check log name");
  const filePath = path.join(CHECK_LOG_DIR_PATH, `last-${safeName}.log`);
  await fs.writeFile(filePath, output, "utf8");
  return filePath;
}

function buildGenericTestStatus(result, stage, subset = null) {
  return {
    recordedAt: new Date().toISOString(),
    command: result?.command ?? "",
    commandTemplate: result?.commandTemplate ?? "",
    targetStage: stage ?? null,
    targetSubset: normalizeTestSubset(subset) ?? null,
    usesStageTemplate: Boolean(result?.usesStageTemplate),
    usesSubsetTemplate: Boolean(result?.usesSubsetTemplate),
    exitCode: result?.exitCode ?? null,
    allTestsPassed: Boolean(result?.passed),
    stageCount: 0,
    stagesPassed: 0,
    testsPassed: result?.passed ? 1 : 0,
    testsTotal: 1,
    failingStage: null,
    passingThrough: null,
    firstFailureLine: result?.passed ? null : `${result?.name ?? "check"} failed`,
    firstFailureKind: null,
    timeoutFailures: 0,
    timeoutExpectationFailures: 0,
    regressions: [],
    stages: [],
  };
}

async function initializeRunRepository({ workdir, branchName }) {
  await assertPathDoesNotExist(workdir);
  await assertRemoteBranchDoesNotExist(branchName);
  await cloneRunRepository(workdir);
  await runGitCommand(["checkout", DEFAULT_BASE_BRANCH], workdir);
  await runGitCommand(["pull", "--ff-only", "origin", DEFAULT_BASE_BRANCH], workdir);
  await runGitCommand(["branch", branchName, `origin/${DEFAULT_BASE_BRANCH}`], workdir);
  await runGitCommand(["checkout", branchName], workdir);
  await runGitCommand(["push", "--set-upstream", "origin", branchName], workdir);
  log(`Initialized ${workdir} on branch ${branchName} from origin/${DEFAULT_BASE_BRANCH}`);
}

async function assertPathDoesNotExist(targetPath) {
  if (await pathExists(targetPath)) {
    throw new Error(`${targetPath} already exists`);
  }
}

async function cloneRunRepository(workdir) {
  if (await pathExists(workdir)) {
    const stat = await fs.stat(workdir);
    if (!stat.isDirectory()) {
      throw new Error(`${workdir} already exists`);
    }
  } else {
    await fs.mkdir(path.dirname(workdir), { recursive: true });
  }

  const cloneResult = await runCommand(
    `git clone --single-branch --branch ${shellEscape(DEFAULT_BASE_BRANCH)} ` +
      `${shellEscape(DEFAULT_REPO_URL)} ${shellEscape(workdir)}`,
    process.cwd(),
  );
  if (cloneResult.exitCode !== 0) {
    throw new Error(`Failed to clone ${DEFAULT_REPO_URL} into ${workdir}:\n${cloneResult.output}`);
  }
  log(`Cloned ${DEFAULT_REPO_URL} (${DEFAULT_BASE_BRANCH} only) into ${workdir}`);
}

async function assertRemoteBranchDoesNotExist(branchName) {
  const remoteResult = await runCommand(
    `git ls-remote --exit-code --heads ${shellEscape(DEFAULT_REPO_URL)} ${shellEscape(branchName)}`,
    process.cwd(),
  );
  if (remoteResult.exitCode === 0) {
    throw new Error(`Remote branch origin/${branchName} already exists`);
  }
  if (remoteResult.exitCode !== 2) {
    throw new Error(`Failed to inspect remote branch origin/${branchName}`);
  }
}

async function pushCurrentBranch(workdir) {
  const branchNameResult = await runGitCommand(["branch", "--show-current"], workdir);
  const branchName = branchNameResult.output.trim();
  if (!branchName) {
    throw new Error(`No current git branch is checked out in ${workdir}`);
  }
  await runGitCommand(["push", "origin", branchName], workdir);
  log(`Pushed branch ${branchName} to origin`);
}

async function runGitCommand(args, cwd) {
  const result = await runCommand(
    `git ${args.map((arg) => shellEscape(arg)).join(" ")}`,
    cwd,
  );
  if (result.exitCode !== 0) {
    const description = args.join(" ");
    throw new Error(`Git command failed in ${cwd}: git ${description}\n${result.output}`);
  }
  return result;
}

async function getGitStatus(cwd) {
  const result = await runCommand("git status --short", cwd);
  if (result.exitCode !== 0) {
    throw new Error(`Failed to run git status in ${cwd}`);
  }
  return {
    clean: result.output.trim() === "",
    output: result.output,
  };
}

async function prepareLoopGoalForTurn({
  storage,
  recovery,
  threadId,
  testStatus,
  gitStatus,
  turnNumber,
  phase,
  phaseStatus,
  agentProfile,
  preserveExistingGoal = false,
}) {
  // An interrupted Ralph turn still owns its original objective and usage.
  // Keep this outside the new-goal fallback: a failed read must never reset an
  // existing native goal or silently replace it with a portable prompt goal.
  if (agentProfile.provider === "codex" && preserveExistingGoal) {
    if (!threadId) throw new Error("Cannot preserve a Codex goal without its thread id");
    return withCodexAppServer(async (client) => {
      const savedState = await loadState();
      const { goal, reactivated } = await readResumableCodexGoal(client, threadId, {
        authenticationFailure: interruptedCodexAuthentication(savedState),
        providerFailure: savedState.codexGoalInterruption,
      });
      if (reactivated) {
        log(`Reactivated interrupted Codex goal for thread ${threadId}`);
      }
      log(`Preserving existing Codex loop goal: ${previewText(goal.objective)}`);
      return { threadId, goal, startedThread: false, preserved: true };
    });
  }

  const task = recovery ? storageRecoveryTask(recovery, phaseStatus) :
    buildLoopGoalObjective({ testStatus, gitStatus, turnNumber, phase, phaseStatus });
  // Storage guidance rides in the turn prompt. Keep it out of the graded
  // condition unless storage recovery is the task itself.
  const objective = storage && recovery ? truncateGoalObjective(`${task}\n\n${storage}`) : task;
  if (agentProfile.provider !== "codex") {
    return prepareRalphLoopGoalForTurn({ threadId, turnNumber, agentProfile, objective });
  }

  try {
    return await withCodexAppServer(async (client) => {
      let activeThreadId = threadId;
      let startedThread = false;
      if (!activeThreadId) {
        const startResponse = await client.request(
          "thread/start",
          buildAppServerThreadStartParams(agentProfile),
        );
        activeThreadId = startResponse?.thread?.id ?? null;
        if (!activeThreadId) {
          throw new Error(`thread/start did not return a thread id: ${JSON.stringify(startResponse)}`);
        }
        startedThread = true;
        log(`Pre-created Codex thread ${activeThreadId} for loop goal`);
      }

      await client.request("thread/goal/clear", { threadId: activeThreadId });

      const params = {
        threadId: activeThreadId,
        objective,
        status: "active",
      };
      if (CONFIG.goalTokenBudget != null) {
        params.tokenBudget = CONFIG.goalTokenBudget;
      }

      const response = await client.request("thread/goal/set", params);
      if (!response?.goal) {
        throw new Error(`thread/goal/set did not return a goal: ${JSON.stringify(response)}`);
      }
      log(`Set Codex loop goal: ${previewText(response.goal.objective)}`);
      return { threadId: activeThreadId, goal: response.goal, startedThread };
    });
  } catch (error) {
    log(`Failed to set Codex loop goal; using portable prompt goal: ${formatErrorMessage(error)}`);
    return prepareRalphLoopGoalForTurn({ threadId, turnNumber, agentProfile, objective });
  }
}

async function completeLoopGoalIfPresent(
  threadId,
  testStatus,
  turnNumber,
  agentProfile,
) {
  if (!CONFIG.loopGoalsEnabled || !threadId) {
    return;
  }

  if (agentProfile.provider === "agy") {
    // The CLI must report completion before Ralph consumes the turn.
    return;
  }

  if (agentProfile.provider !== "codex") {
    await completePortableLoopGoalIfPresent(threadId, testStatus, turnNumber);
    return;
  }

  try {
    await withCodexAppServer(async (client) => {
      const current = await client.request("thread/goal/get", { threadId });
      if (!current?.goal) return;
      // Only the model completes a native goal. Passing checks and committing
      // a dirty worktree are necessary gates, not evidence the audit is done.
      assertCodexGoalComplete(current.goal, threadId);
      const record = buildRalphGoalEventRecord({
        action: "complete",
        goal: current.goal,
        threadId,
        turnNumber,
        testStatus,
      });
      await appendRalphEventRecord(record);
      log(`Confirmed Codex loop goal complete: ${previewText(current.goal.objective)}`);
    });
  } catch (error) {
    // Old providers without native goals use Ralph's portable goal file.
    // Never use that fallback to override an observed incomplete native goal.
    if (error?.codexGoalVerification || !(await readPortableGoalState(threadId))) throw error;
    log(`Native Codex goal unavailable; using portable goal: ${formatErrorMessage(error)}`);
  }
  await completePortableLoopGoalIfPresent(threadId, testStatus, turnNumber);
}

async function prepareRalphLoopGoalForTurn({ threadId, turnNumber, agentProfile, objective }) {
  // These providers mint their own conversation/session ids on the first turn,
  // so leave the thread id unset until the provider reports it.
  const activeThreadId =
    threadId ??
    (["agy", "antigravity", "claude", "codex"].includes(agentProfile.provider)
      ? null
      : generateProviderThreadId(agentProfile.provider));
  const startedThread = !threadId;
  const nativeAgyGoal = agentProfile.provider === "agy";
  const now = new Date().toISOString();
  const goal = {
    id: `ralph-goal-${turnNumber}`,
    provider: nativeAgyGoal ? "agy" : "ralph-portable",
    threadId: activeThreadId,
    objective,
    status: "active",
    createdAt: now,
    updatedAt: now,
    ...(!nativeAgyGoal && CONFIG.goalTokenBudget != null ? { tokenBudget: CONFIG.goalTokenBudget } : {}),
  };
  if (!nativeAgyGoal) await writePortableGoalState(goal);
  log(`Set ${nativeAgyGoal ? "Antigravity CLI" : "portable"} loop goal: ${previewText(goal.objective)}`);
  return { threadId: activeThreadId, goal, startedThread };
}

async function completePortableLoopGoalIfPresent(threadId, testStatus, turnNumber) {
  try {
    const goal = await readPortableGoalState(threadId);
    if (!goal || goal.status === "complete") {
      return;
    }
    const completedGoal = {
      ...goal,
      threadId: goal.threadId ?? threadId,
      status: "complete",
      updatedAt: new Date().toISOString(),
    };
    await writePortableGoalState(completedGoal);
    await appendRalphEventRecord(buildRalphGoalEventRecord({
      action: "complete",
      goal: completedGoal,
      threadId,
      turnNumber,
      testStatus,
    }));
    log(`Marked portable loop goal complete: ${previewText(completedGoal.objective)}`);
  } catch (error) {
    log(`Failed to mark portable loop goal complete: ${formatErrorMessage(error)}`);
  }
}

async function writePortableGoalState(goal) {
  await fs.mkdir(CONFIG.stateDir, { recursive: true });
  await fs.writeFile(getPortableGoalPath(), JSON.stringify(goal, null, 2), "utf8");
}

async function readPortableGoalState(threadId) {
  try {
    const raw = await fs.readFile(getPortableGoalPath(), "utf8");
    const goal = JSON.parse(raw);
    if (goal?.threadId && threadId && goal.threadId !== threadId) {
      return null;
    }
    return goal;
  } catch (error) {
    if (error?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function getPortableGoalPath() {
  return path.join(CONFIG.stateDir, "current-goal.json");
}

function buildLoopGoalObjective({ testStatus, gitStatus, turnNumber, phase = null, phaseStatus = null }) {
  phase = phase ?? CONFIG.phases[0];
  const stage = resolveTemplateStage(testStatus, phaseStatus);
  const goalTemplate = phase && stage
    ? PROMPT_PARTIALS.phaseStageGoals?.[phase.name]?.[stage]?.content
    : null;
  const fallbackGoalTemplate = phase ? PROMPT_PARTIALS.phaseGoals?.[phase.name]?.content : null;
  const selectedGoalTemplate = goalTemplate ?? fallbackGoalTemplate;
  if (selectedGoalTemplate) {
    return truncateGoalObjective(renderTemplateContent(
      selectedGoalTemplate,
      buildTemplateContext({ testStatus, gitStatus, turnNumber, phase, phaseStatus }),
    ));
  }

  const objectiveStage = getObjectiveTargetStage(testStatus) ?? "";
  const subset = testStatus?.targetSubset ?? phaseStatus?.subset ?? "";
  const validationLines = buildModelValidationLines({ testStatus, phaseStatus });
  const lines = [
    `Ralph loop ${turnNumber} ${phase.name} phase for ${CONFIG.runName}.`,
    "",
    "This goal is the completion gate. The accompanying turn prompt is mandatory, not advisory: every explicit implementation, design, validation, cleanup, documentation, and handoff instruction in that prompt is part of this goal.",
    "",
  ];

  if (objectiveStage) {
    lines.push(`Current stage: ${objectiveStage}.`);
  }
  if (subset) {
    lines.push(`Current test subset: ${subset}.`);
  } else if (isSliceDriverMode()) {
    lines.push("Current test subset: full stage.");
  }
  lines.push(`Current phase: ${phase.name}.`);

  lines.push("Completion criteria:");
  if (phaseStatus?.allRequiredPassed && !gitStatus.clean) {
    lines.push(
      "- The model-owned phase work described in the accompanying turn prompt is complete.",
      "- Ralph-owned external gates remain Ralph's responsibility to verify after this turn.",
      "- Intended changes are committed.",
      "- `git status --short` is empty before handing control back.",
    );
  } else {
    lines.push(
      "- Complete the model-owned phase work described in the accompanying turn prompt.",
      "- Make every failing required check pass before returning.",
      "Validation owned by this turn:",
      ...validationLines,
      "- Do not mark the goal incomplete only because Ralph-owned external gates still need Ralph to run them.",
      "- Keep prior behavior intact while working on the current target.",
      "- Intended changes are committed.",
      "- `git status --short` is empty before handing control back.",
    );
  }

  return truncateGoalObjective(lines.join("\n"));
}

function buildLoopGoalTaskLines({ testStatus, gitStatus, phase = null, phaseStatus = null }) {
  const lines = [];

  if (phaseStatus?.allRequiredPassed && !gitStatus.clean) {
    lines.push(
      "All required phase checks now pass, but the worktree is dirty.",
      "Commit intended changes now as cohesive progress commits and leave `git status --short` empty before handing control back.",
    );
    return lines;
  }

  if (phaseStatus?.failedRequiredChecks?.length > 0) {
    const failedChecks = phaseStatus.failedRequiredChecks
      .map((check) => `\`${check.name}\``)
      .join(", ");
    lines.push(`Required phase check(s) ${failedChecks} are failing.`);
  }

  if (phaseStatus?.allRequiredPassed && phase?.runWhenChecksPass) {
    lines.push(`All required checks pass; complete the required \`${phase.name}\` phase work before returning.`);
    return lines;
  }

  if (testStatus.regressions.length > 0) {
    lines.push(
      `Regressions found in ${formatStageList(testStatus.regressions)}; fix them as blockers while keeping the current target.`,
    );
  }

  if (testStatus.passingThrough && testStatus.failingStage) {
    const targetStage = getObjectiveTargetStage(testStatus);
    const reportTarget = targetStage
      ? buildTestCommandForStage(targetStage, testStatus?.targetSubset ?? phaseStatus?.subset)
      : getTestStatusCommand(testStatus);
    lines.push(
      `Assignments through \`${testStatus.passingThrough}\` pass.`,
      `Make \`${reportTarget}\` fully pass before returning, without regressing previous assignments.`,
    );
    if (testStatus.regressions.length > 0 && testStatus.failingStage !== targetStage) {
      lines.push(`The first blocking regression is in \`${testStatus.failingStage}\`.`);
    }
  } else if (testStatus.failingStage) {
    const reportTarget = buildTestCommandForStage(testStatus.failingStage, testStatus?.targetSubset ?? phaseStatus?.subset);
    lines.push(`Make \`${reportTarget}\` fully pass before returning and continue toward the full suite.`);
  } else {
    lines.push(
      `Fix the current \`${getTestStatusCommand(testStatus)}\` failure.`,
      `Latest exit code: ${testStatus.exitCode}`,
    );
  }

  const firstBlockerLine = formatFirstBlockerLine(testStatus);
  if (firstBlockerLine) {
    lines.push(firstBlockerLine);
  }

  return lines;
}

function getTestStatusCommand(testStatus) {
  return testStatus?.command ?? getPrimaryCheck().command;
}

function buildTestCommandForStage(stageName, subset = null) {
  return buildCheckCommandForStage(getPrimaryCheck(), stageName, subset);
}

function buildCheckCommandForStage(check, stageName, subset = null) {
  const normalizedStage = normalizeStageName(check.targetStage) ?? normalizeStageName(stageName);
  const normalizedSubset = normalizeTestSubset(subset);
  if (
    (normalizedStage && hasTestCommandStagePlaceholder(check.command)) ||
    hasTestCommandSubsetPlaceholder(check.command)
  ) {
    return renderTestCommandTemplate(check.command, normalizedStage, normalizedSubset);
  }
  return check.command;
}

function buildTestCommandContext(state) {
  const stage = resolveActiveTestStage(state);
  return buildCheckCommandContext(getPrimaryCheck(), stage, resolveActiveTestSubset(state, stage));
}

function buildCheckCommandContext(check, activeStage, activeSubset = null) {
  const usesStageTemplate = hasTestCommandStagePlaceholder(check.command);
  const usesSubsetTemplate = hasTestCommandSubsetPlaceholder(check.command);
  const targetStage = normalizeStageName(check.targetStage);
  const activeNormalizedStage = normalizeStageName(activeStage);
  const commandStage = targetStage ?? activeNormalizedStage;
  const stage = usesStageTemplate || targetStage ? commandStage : null;
  const subset = usesSubsetTemplate ? normalizeTestSubset(activeSubset) : null;
  const command = usesStageTemplate || usesSubsetTemplate
    ? renderTestCommandTemplate(check.command, stage, subset)
    : check.command;
  return {
    checkName: check.name,
    template: check.command,
    command,
    internalCheck: parseInternalCheckCommand(command),
    stage,
    subset,
    targetStage,
    usesStageTemplate,
    usesSubsetTemplate,
  };
}

function getActivePhaseChecks(phase, stageName) {
  return phase.checks
    .map((name) => getCheckByName(name))
    .filter((check) => checkAppliesToStage(check, stageName));
}

function checkAppliesToStage(check, stageName) {
  const stage = normalizeStageName(stageName);
  if (check.onlyStages.length > 0 && (!stage || !check.onlyStages.includes(stage))) {
    return false;
  }
  if (stage && check.excludeStages.includes(stage)) {
    return false;
  }
  return true;
}

function getPrimaryCheck() {
  return CONFIG.checks.find((check) => check.primary) ?? CONFIG.checks[0];
}

function getCheckByName(name) {
  const check = CONFIG.checks.find((candidate) => candidate.name === name);
  if (!check) {
    throw new Error(`Unknown check ${name}`);
  }
  return check;
}

function hasTestCommandStagePlaceholder(command) {
  return /\bpaX\b/.test(command) ||
    /\{\{\s*(?:stage|pa|paStage|testStage|failingStage)\s*\}\}/.test(command) ||
    /\{\{\s*stageNumber\s*\}\}/.test(command) ||
    /\{\{\s*(?:priorStageSubsetsTestCommand|stagePrefixTestCommand)\s*\}\}/.test(command) ||
    /\{(?:stage|pa|paStage|testStage|failingStage)\}/.test(command) ||
    /\{(?:priorStageSubsetsTestCommand|stagePrefixTestCommand)\}/.test(command);
}

function hasTestCommandSubsetPlaceholder(command) {
  return /\{\{\s*(?:subset|testSubset|testSubsetShell|subsetShell|testSubsetOrFull|testSubsetOrFullShell|testSubsetStage|testSubsetStageShell|testSubsetStageMakeArg|testStagePrefixSubset|testStagePrefixSubsetShell|testStagePrefixMakeArg|testSubsetLabel|targetLabel|targetLabelShell|priorStageSubsetsTestCommand|priorStageSubsetsCount|stagePrefixTestCommand)\s*\}\}/.test(command) ||
    /\{(?:subset|testSubset|testSubsetShell|subsetShell|testSubsetOrFull|testSubsetOrFullShell|testSubsetStage|testSubsetStageShell|testSubsetStageMakeArg|testStagePrefixSubset|testStagePrefixSubsetShell|testStagePrefixMakeArg|testSubsetLabel|targetLabel|targetLabelShell|priorStageSubsetsTestCommand|priorStageSubsetsCount|stagePrefixTestCommand)\}/.test(command);
}

function renderTestCommandTemplate(command, stageName, subset = null) {
  const normalizedStage = normalizeStageName(stageName);
  if (!normalizedStage && hasTestCommandStagePlaceholder(command)) {
    throw new Error(`Cannot render test command template without a pa stage: ${command}`);
  }

  const normalizedSubset = normalizeTestSubset(subset);
  const stageNumberText = normalizedStage?.slice(2) ?? "";
  const subsetText = normalizedSubset ?? "";
  const subsetShellText = shellEscape(subsetText);
  const subsetOrFullText = normalizedSubset ?? "full-stage";
  const subsetOrFullShellText = shellEscape(subsetOrFullText);
  const subsetStageText = buildStageScopedTestSubset(normalizedStage, normalizedSubset);
  const subsetStageShellText = shellEscape(subsetStageText);
  const subsetStageMakeArgText = subsetStageText ? `GLOB=${subsetStageShellText}` : "";
  const stagePrefixSubsetText = buildStagePrefixTestSubset(normalizedStage, normalizedSubset);
  const stagePrefixSubsetShellText = shellEscape(stagePrefixSubsetText);
  const stagePrefixMakeArgText = stagePrefixSubsetText ? `GLOB=${stagePrefixSubsetShellText}` : "";
  const stagePrefixTestCommandText = buildStagePrefixTestCommand(normalizedStage, normalizedSubset);
  const subsetLabel = formatSubsetLabel(normalizedSubset);
  const targetLabel = formatTargetLabel(normalizedStage, normalizedSubset);
  const targetLabelShellText = shellEscape(targetLabel);
  const priorStageSubsets = getPriorTestSubsetNames(normalizedStage, normalizedSubset);
  const priorStageSubsetsCountText = String(priorStageSubsets.length);
  const priorStageSubsetsTestCommandText = buildPriorStageSubsetsCheckCommand(normalizedStage, normalizedSubset);
  return command
    .replace(/\bpaX\b/g, normalizedStage ?? "")
    .replace(/\{\{\s*(?:stage|pa|paStage|testStage|failingStage)\s*\}\}/g, normalizedStage ?? "")
    .replace(/\{\{\s*stageNumber\s*\}\}/g, stageNumberText)
    .replace(/\{\{\s*(?:subset|testSubset)\s*\}\}/g, subsetText)
    .replace(/\{\{\s*(?:subsetShell|testSubsetShell)\s*\}\}/g, subsetShellText)
    .replace(/\{\{\s*testSubsetOrFull\s*\}\}/g, subsetOrFullText)
    .replace(/\{\{\s*testSubsetOrFullShell\s*\}\}/g, subsetOrFullShellText)
    .replace(/\{\{\s*testSubsetStage\s*\}\}/g, subsetStageText)
    .replace(/\{\{\s*testSubsetStageShell\s*\}\}/g, subsetStageShellText)
    .replace(/\{\{\s*testSubsetStageMakeArg\s*\}\}/g, subsetStageMakeArgText)
    .replace(/\{\{\s*testStagePrefixSubset\s*\}\}/g, stagePrefixSubsetText)
    .replace(/\{\{\s*testStagePrefixSubsetShell\s*\}\}/g, stagePrefixSubsetShellText)
    .replace(/\{\{\s*testStagePrefixMakeArg\s*\}\}/g, stagePrefixMakeArgText)
    .replace(/\{\{\s*testSubsetLabel\s*\}\}/g, subsetLabel)
    .replace(/\{\{\s*targetLabel\s*\}\}/g, targetLabel)
    .replace(/\{\{\s*targetLabelShell\s*\}\}/g, targetLabelShellText)
    .replace(/\{\{\s*priorStageSubsetsTestCommand\s*\}\}/g, priorStageSubsetsTestCommandText)
    .replace(/\{\{\s*priorStageSubsetsCount\s*\}\}/g, priorStageSubsetsCountText)
    .replace(/\{\{\s*stagePrefixTestCommand\s*\}\}/g, stagePrefixTestCommandText)
    .replace(/\{(?:stage|pa|paStage|testStage|failingStage)\}/g, normalizedStage ?? "")
    .replace(/\{(?:subset|testSubset)\}/g, subsetText)
    .replace(/\{(?:subsetShell|testSubsetShell)\}/g, subsetShellText)
    .replace(/\{testSubsetOrFull\}/g, subsetOrFullText)
    .replace(/\{testSubsetOrFullShell\}/g, subsetOrFullShellText)
    .replace(/\{testSubsetStage\}/g, subsetStageText)
    .replace(/\{testSubsetStageShell\}/g, subsetStageShellText)
    .replace(/\{testSubsetStageMakeArg\}/g, subsetStageMakeArgText)
    .replace(/\{testStagePrefixSubset\}/g, stagePrefixSubsetText)
    .replace(/\{testStagePrefixSubsetShell\}/g, stagePrefixSubsetShellText)
    .replace(/\{testStagePrefixMakeArg\}/g, stagePrefixMakeArgText)
    .replace(/\{testSubsetLabel\}/g, subsetLabel)
    .replace(/\{targetLabel\}/g, targetLabel)
    .replace(/\{targetLabelShell\}/g, targetLabelShellText)
    .replace(/\{priorStageSubsetsTestCommand\}/g, priorStageSubsetsTestCommandText)
    .replace(/\{priorStageSubsetsCount\}/g, priorStageSubsetsCountText)
    .replace(/\{stagePrefixTestCommand\}/g, stagePrefixTestCommandText);
}

function parseInternalCheckCommand(command) {
  if (typeof command !== "string") {
    return null;
  }
  if (command.startsWith("ralph:prior-stage-subsets")) {
    return "prior-stage-subsets";
  }
  if (command.startsWith("ralph:current-stage-progress")) {
    return "current-stage-progress";
  }
  return null;
}

async function runInternalCheck(context, checkState = {}) {
  if (context.internalCheck === "prior-stage-subsets") {
    return runPriorStageSubsetsCheck(context);
  }
  if (context.internalCheck === "current-stage-progress") {
    return runCurrentStageProgressCheck(context, checkState);
  }
  throw new Error(`Unknown internal check ${context.internalCheck}`);
}

async function runCurrentStageProgressCheck(context, checkState = {}) {
  const stage = normalizeStageName(context.stage);
  const progressOptions = parseCurrentStageProgressOptions(context.command);
  const sourceCheckName = progressOptions.sourceCheckName;
  const mode = progressOptions.mode;
  const sourceResult = sourceCheckName
    ? checkState.resultsByName?.get(sourceCheckName)
    : findLatestTestResult(checkState.resultsByName);
  const currentStatus = sourceResult?.testStatus;
  const baselineStatus = checkState.baselineTestStatus;
  const currentStage = findTestStatusStage(currentStatus, stage);
  const baselineStage = findTestStatusStage(baselineStatus, stage);
  const currentPassed = currentStagePassedCount(currentStage);
  const baselinePassed = currentStagePassedCount(baselineStage);
  const currentTotal = Number.isFinite(currentStage?.total) ? currentStage.total : null;
  const progress = evaluateStageProgress({
    baselineTestStatus: baselineStatus,
    currentTestStatus: currentStatus,
    stage,
    mode,
  });
  const earlierStagesPass = testStatusStagesBeforeTargetPass(currentStatus, stage);
  const stageComplete = sourceResult?.passed !== false &&
    (currentStatus?.exitCode == null || currentStatus.exitCode === 0) &&
    currentStage?.status === "pass" && currentTotal != null &&
    currentPassed >= currentTotal;
  const pendingProgress = evaluatePendingCheckpointProgress({
    pendingCheckpoint: checkState.pendingCheckpoint,
    phase: checkState.phaseName,
    stage,
    subset: checkState.targetSubset,
    currentPassed,
    currentPassedUpperBound: currentStage?.passedUpperBound,
    currentTotal,
  });

  const lines = [
    `Ralph current-stage progress check for ${stage ?? "unknown stage"}.`,
    `Source check: ${sourceCheckName ?? "latest test check"}.`,
    `Mode: ${mode}.`,
    `Baseline ${stage ?? "stage"}: ${formatCountPair(baselinePassed, Number.isFinite(baselineStage?.total) ? baselineStage.total : null)}.`,
    `Current ${stage ?? "stage"}: ${formatCountPair(currentPassed, currentTotal)}.`,
    `Baseline failures: ${formatFailureEvidence(progress.baseline)}.`,
    `Current failures: ${formatFailureEvidence(progress.current)}.`,
    `Earlier stages: ${earlierStagesPass ? "pass" : "fail or unknown"}.`,
  ];
  if (pendingProgress) {
    lines.push(
      `Pending checkpoint: ${formatCountPair(
        pendingProgress.pending.achievedPassed,
        pendingProgress.pending.total,
      )} achieved from baseline ${formatCountPair(
        pendingProgress.pending.baselinePassed,
        pendingProgress.pending.total,
      )}.`,
    );
  }

  if (!stage) {
    lines.push("FAIL: no active PA stage is available.");
    return { exitCode: 1, output: lines.join("\n") };
  }
  if (!sourceResult?.testStatus) {
    lines.push(`FAIL: source test check ${sourceCheckName ?? "(latest)"} did not produce a test status.`);
    return { exitCode: 1, output: lines.join("\n") };
  }
  if (!currentStage) {
    lines.push(`FAIL: source test status does not include ${stage}.`);
    return { exitCode: 1, output: lines.join("\n") };
  }
  if (!earlierStagesPass) {
    lines.push(`FAIL: a stage before ${stage} is not passing in the source test status.`);
    return { exitCode: 1, output: lines.join("\n") };
  }
  if (currentTotal != null && currentPassed >= currentTotal &&
      currentStatus.exitCode != null && currentStatus.exitCode !== 0) {
    lines.push(`FAIL: counted tests pass, but source check exited ${currentStatus.exitCode}; resolve its uncounted failure.`);
    return { exitCode: 1, output: lines.join("\n") };
  }
  if (stageComplete && (!baselineStage || progress.passed)) {
    lines.push(`PASS: ${stage} is complete.`);
    lines.push("===== ALL TESTS PASSED SUCCESSFULLY! =====");
    return { exitCode: 0, output: lines.join("\n") };
  }
  if (pendingProgress) {
    if (!pendingProgress.totalMatches) {
      lines.push("FAIL: current PA total differs from the pending checkpoint total.");
      return { exitCode: 1, output: lines.join("\n") };
    }
    if (!pendingProgress.exact) {
      lines.push("FAIL: current PA has a fail-fast unknown tail and cannot preserve a pending checkpoint.");
      return { exitCode: 1, output: lines.join("\n") };
    }
    if (pendingProgress.passed) {
      lines.push(
        `PASS: pending checkpoint ${formatCountPair(
          pendingProgress.pending.achievedPassed,
          pendingProgress.pending.total,
        )} was preserved while recovery blockers were addressed.`,
      );
      lines.push("===== ALL TESTS PASSED SUCCESSFULLY! =====");
      return { exitCode: 0, output: lines.join("\n") };
    }
    lines.push(
      `FAIL: current PA passing tests dropped below pending checkpoint ${formatCountPair(
        pendingProgress.pending.achievedPassed,
        pendingProgress.pending.total,
      )}.`,
    );
    return { exitCode: 1, output: lines.join("\n") };
  }
  if (!baselineStage) {
    lines.push(`FAIL: no turn-start baseline for ${stage}; run a provider turn before accepting this gate.`);
    return { exitCode: 1, output: lines.join("\n") };
  }
  if (progress.passed) {
    lines.push(mode === "preserve"
      ? `PASS: ${stage} failure count was preserved without reducing test coverage.`
      : `PASS: ${stage} failure count decreased by ${
          progress.baseline.knownFailed - progress.current.knownFailed
        } without reducing test coverage.`);
    lines.push("===== ALL TESTS PASSED SUCCESSFULLY! =====");
    return { exitCode: 0, output: lines.join("\n") };
  }

  if (progress.reason === "coverage-reduced") {
    lines.push(`FAIL: ${stage} test coverage dropped below the turn-start total.`);
  } else if (progress.reason === "inexact-counts" || progress.reason === "missing-counts") {
    lines.push(`FAIL: ${stage} does not have exact failure counts for both runs.`);
  } else {
    lines.push(mode === "preserve"
      ? `FAIL: ${stage} failure count increased above the turn-start baseline.`
      : `FAIL: ${stage} failure count did not decrease below the turn-start baseline.`);
  }
  return { exitCode: 1, output: lines.join("\n") };
}

function formatFailureEvidence(snapshot) {
  if (!snapshot) {
    return "unknown";
  }
  return snapshot.exact
    ? String(snapshot.knownFailed)
    : `at least ${snapshot.knownFailed} (${snapshot.unknown} tests unrun)`;
}

function parseCurrentStageProgressOptions(command) {
  const parts = String(command ?? "").trim().split(/\s+/);
  let sourceCheckName = null;
  let mode = "improve";
  for (const part of parts.slice(1)) {
    if (!part) {
      continue;
    }
    const assignment = part.match(/^([A-Za-z0-9._-]+)=(.+)$/);
    if (assignment) {
      const key = assignment[1];
      const value = assignment[2];
      if (key === "mode") {
        mode = normalizeCurrentStageProgressMode(value);
      } else if (key === "source" || key === "sourceCheck" || key === "check") {
        sourceCheckName = sanitizeIdentifier(value, "current-stage-progress source check");
      }
      continue;
    }
    const normalizedMode = tryNormalizeCurrentStageProgressMode(part);
    if (normalizedMode) {
      mode = normalizedMode;
      continue;
    }
    if (!sourceCheckName) {
      sourceCheckName = sanitizeIdentifier(part, "current-stage-progress source check");
    }
  }
  return { sourceCheckName, mode };
}

function normalizeCurrentStageProgressMode(value) {
  const mode = tryNormalizeCurrentStageProgressMode(value);
  if (!mode) {
    throw new Error(`current-stage-progress mode must be improve or preserve: ${value}`);
  }
  return mode;
}

function tryNormalizeCurrentStageProgressMode(value) {
  const text = String(value ?? "").trim().toLowerCase();
  if (text === "improve" || text === ">" || text === "increase") {
    return "improve";
  }
  if (text === "preserve" || text === ">=" || text === "nonregression" || text === "non-regression") {
    return "preserve";
  }
  return null;
}

function findLatestTestResult(resultsByName) {
  let latest = null;
  for (const result of resultsByName?.values?.() ?? []) {
    if (result?.testStatus) {
      latest = result;
    }
  }
  return latest;
}

function findTestStatusStage(testStatus, stageName) {
  const stage = normalizeStageName(stageName);
  if (!stage) {
    return null;
  }
  return (testStatus?.stages ?? []).find((candidate) => candidate.name === stage) ?? null;
}

function currentStagePassedCount(stage) {
  return Number.isFinite(stage?.passed) ? stage.passed : 0;
}

function testStatusStagesBeforeTargetPass(testStatus, stageName) {
  const stage = normalizeStageName(stageName);
  const stages = testStatus?.stages ?? [];
  const index = stages.findIndex((candidate) => candidate.name === stage);
  if (!stage || index < 0) {
    return false;
  }
  return stages.slice(0, index).every((candidate) => candidate.status === "pass");
}

function formatCountPair(passed, total) {
  return total == null ? `${passed}/?` : `${passed}/${total}`;
}

async function runPriorStageSubsetsCheck(context) {
  const stage = normalizeStageName(context.stage);
  const subset = normalizeTestSubset(context.subset);
  const priorSubsets = getPriorTestSubsetNames(stage, subset);
  if (!stage || !subset || priorSubsets.length === 0) {
    return {
      exitCode: 0,
      output: [
        `No prior stage subsets to check before ${formatTargetLabel(stage, subset)}.`,
        "===== ALL TESTS PASSED SUCCESSFULLY! =====",
      ].join("\n"),
    };
  }

  const outputs = [
    `Ralph prior stage subset check for ${formatTargetLabel(stage, subset)}.`,
  ];
  const scopedSubset = priorSubsets
    .map((priorSubset) => buildStageScopedTestSubset(stage, priorSubset))
    .filter(Boolean)
    .join(" ");
  const command = `make test-${stage} GLOB=${shellEscape(scopedSubset)}`;
  outputs.push("", `===== Ralph prior subsets ${scopedSubset} =====`, `$ ${command}`);
  const run = await runCommand(command, CONFIG.workdir, { limitResources: true });
  outputs.push(sanitizePriorSubsetOutput(run.output));
  if (run.exitCode !== 0) {
    return {
      exitCode: run.exitCode,
      output: outputs.join("\n").trim(),
    };
  }

  outputs.push("", "===== ALL TESTS PASSED SUCCESSFULLY! =====");
  return {
    exitCode: 0,
    output: outputs.join("\n").trim(),
  };
}

function sanitizePriorSubsetOutput(output) {
  return String(output ?? "")
    .replace(/^===== ALL TESTS PASSED SUCCESSFULLY!(?: \([^)]+\))? =====$/gm, "===== PRIOR SUBSET TESTS PASSED =====")
    .trim();
}

function resolveActiveTestStage(state) {
  const savedStage = normalizeStageName(state?.activeStage);
  if (savedStage) {
    return savedStage;
  }
  const continuationStage = completedRunContinuationStage(state);
  if (continuationStage) {
    return continuationStage;
  }
  const explicitTargetStage = normalizeStageName(state?.lastTestStatus?.targetStage);
  if (explicitTargetStage && state?.lastTestStatus?.usesStageTemplate === false) {
    return explicitTargetStage;
  }
  const failingStage = normalizeStageName(state?.lastTestStatus?.failingStage);
  if (failingStage) {
    return failingStage;
  }
  const lastPassingStage = normalizeStageName(state?.lastTestStatus?.passingThrough);
  if (state?.lastExitCode === 0 && lastPassingStage && !getNextStageName(lastPassingStage)) {
    return lastPassingStage;
  }
  const nextStage = getNextStageName(state?.lastTestStatus?.passingThrough);
  if (nextStage) {
    return nextStage;
  }
  return getFirstStageName();
}

function resolveActiveTestSubset(state, stageName = null) {
  if (!isSliceDriverMode()) {
    return null;
  }
  const stage = normalizeStageName(stageName) ?? resolveActiveTestStage(state);
  const configuredSubsets = getStageTestSubsets(stage);
  if (configuredSubsets.length === 0) {
    return null;
  }

  const savedSubset = normalizeTestSubset(state?.activeSubset);
  const configuredSavedSubset = getConfiguredTestSubsetName(stage, savedSubset);
  if (configuredSavedSubset) {
    return configuredSavedSubset;
  }

  const statusSubset = normalizeTestSubset(state?.lastTestStatus?.targetSubset);
  const configuredStatusSubset = getConfiguredTestSubsetName(stage, statusSubset);
  if (configuredStatusSubset) {
    return configuredStatusSubset;
  }

  return configuredSubsets[0] ?? null;
}

function resolveActivePhase(state) {
  const savedPhase = CONFIG.phases.find((phase) => phase.name === state?.activePhase);
  if (savedPhase && phaseAppliesToCurrentTarget(savedPhase, state)) {
    // A stopped run may already have queued a regular audit with an older
    // configuration. Leave an in-flight or already attempted review alone.
    return state.pendingVerification && savedPhase.repairPhase && !state.activeTurn && !state.phaseAttempted
      ? getPhaseByName(savedPhase.repairPhase) : savedPhase;
  }
  return CONFIG.phases.find((phase) => !phase.checkpointOnly && phaseAppliesToCurrentTarget(phase, state)) ?? CONFIG.phases[0];
}

function completedRunContinuationStage(state) {
  if (!hasCompletedRunStateMarkers(state)) {
    return null;
  }
  const nextStage = getNextStageAfterCompletedPhase(state.lastTestStatus);
  const stop = stageNumber(CONFIG.stopAfterStage);
  return nextStage && (stop == null || stageNumber(nextStage) <= stop) ? nextStage : null;
}

function isCompletedRunState(state) {
  return hasCompletedRunStateMarkers(state) && !completedRunContinuationStage(state);
}

function hasCompletedRunStateMarkers(state) {
  return Boolean(
    state &&
    state.turnsCompleted > 0 &&
    state.lastExitCode === 0 &&
    state.activeStage == null &&
    state.activeSubset == null &&
    state.activePhase == null,
  );
}

function isStopAfterStageReached(state) {
  const target = stageNumber(CONFIG.stopAfterStage);
  const active = stageNumber(state?.activeStage);
  return target != null && active != null && active > target;
}

function getNextPhase(phase, state = null) {
  const index = CONFIG.phases.findIndex((candidate) => candidate.name === phase?.name);
  if (index < 0) {
    return null;
  }
  for (const candidate of CONFIG.phases.slice(index + 1)) {
    if (candidate.checkpointOnly) {
      continue;
    }
    if (phaseAppliesToCurrentTarget(candidate, state)) {
      return state?.pendingVerification && candidate.repairPhase
        ? getPhaseByName(candidate.repairPhase) : candidate;
    }
  }
  return null;
}

function getPhaseByName(name) {
  if (!name) {
    return null;
  }
  return CONFIG.phases.find((phase) => phase.name === name) ?? null;
}

function resolveCheckpointPhaseName(phase, stage) {
  const normalizedStage = normalizeStageName(stage);
  return (normalizedStage && phase?.checkpointPhases?.[normalizedStage]) || phase?.checkpointPhase || null;
}

function phaseAppliesToCurrentTarget(phase, state = null) {
  if (!phase?.runOnFirstSubsetOnly && !phase?.runOnLastSubsetOnly) {
    return true;
  }
  if (!isSliceDriverMode()) {
    return true;
  }
  const stage = normalizeStageName(state?.activeStage) ?? resolveActiveTestStage(state ?? {});
  const subset = normalizeTestSubset(state?.activeSubset) ?? resolveActiveTestSubset(state ?? {}, stage);
  if (phase.runOnFirstSubsetOnly && !isFirstTestSubsetName(stage, subset)) {
    return false;
  }
  if (phase.runOnLastSubsetOnly && !isLastTestSubsetName(stage, subset)) {
    return false;
  }
  return true;
}

function shouldRunPhaseTurn({ phase, phaseStatus, gitStatus, state }) {
  return phase.runWhenChecksPass &&
    phaseStatus.allRequiredPassed &&
    gitStatus.clean &&
    state.phaseAttempted !== true;
}

function phasePrimaryCheckPassed(phaseStatus) {
  const primary = phaseStatus?.primaryCheck;
  return primary ? primary.passed === true : phaseStatus?.allRequiredPassed === true;
}

function pendingCheckpointStateChanged(previous, current) {
  return JSON.stringify(normalizePendingCheckpoint(previous)) !==
    JSON.stringify(normalizePendingCheckpoint(current));
}

function logPendingCheckpointChange(previousValue, currentValue) {
  const previous = normalizePendingCheckpoint(previousValue);
  const current = normalizePendingCheckpoint(currentValue);
  if (!current) {
    if (previous) {
      log(`Cleared pending checkpoint for ${formatTargetLabel(previous.stage, previous.subset)}.`);
    }
    return;
  }
  const action = previous ? "Advanced" : "Recorded";
  log(
    `${action} pending checkpoint for ${formatTargetLabel(current.stage, current.subset)}: ` +
      `${current.achievedPassed}/${current.total} passing from baseline ` +
      `${current.baselinePassed}/${current.total}.`,
  );
}

function getNextStageAfterPassingCommand(testStatus, gitStatus) {
  if (!testStatus?.usesStageTemplate || testStatus.exitCode !== 0 || !gitStatus.clean) {
    return null;
  }
  const completedStage =
    normalizeStageName(testStatus.passingThrough) ?? normalizeStageName(testStatus.targetStage);
  return getNextStageName(completedStage);
}

function getNextStageAfterCompletedPhase(testStatus) {
  if (testStatus?.exitCode !== 0) {
    return null;
  }
  const targetStage = normalizeStageName(testStatus.targetStage);
  // A literal command can identify its completed stage through targetStage.
  // Commands without either kind of stage binding remain single-command runs.
  if (!testStatus.usesStageTemplate && !targetStage) {
    return null;
  }
  const completedStage = normalizeStageName(testStatus.passingThrough) ?? targetStage;
  return getNextStageName(completedStage);
}

function getNextTargetAfterCompletedPhase(state, testStatus) {
  if (!isSliceDriverMode()) {
    const nextStage = getNextStageAfterCompletedPhase(testStatus);
    return nextStage ? { stage: nextStage, subset: null } : null;
  }

  const completedStage =
    normalizeStageName(testStatus?.targetStage) ??
    normalizeStageName(state?.activeStage) ??
    normalizeStageName(testStatus?.passingThrough);
  if (!completedStage || testStatus?.exitCode !== 0) {
    return null;
  }

  const completedSubset =
    normalizeTestSubset(testStatus?.targetSubset) ??
    normalizeTestSubset(state?.activeSubset) ??
    resolveActiveTestSubset(state, completedStage);
  const nextSubset = getNextTestSubsetName(completedStage, completedSubset);
  if (nextSubset) {
    return { stage: completedStage, subset: nextSubset };
  }

  const nextStage = getNextStageName(completedStage);
  if (!nextStage) {
    return null;
  }
  return {
    stage: nextStage,
    subset: getFirstTestSubsetName(nextStage),
  };
}

function getStateActiveStageAfterTest(testStatus) {
  const targetStage = normalizeStageName(testStatus?.targetStage);
  if (!testStatus?.usesStageTemplate && targetStage) {
    return targetStage;
  }
  if (!testStatus?.usesStageTemplate) {
    return null;
  }
  return (
    targetStage ??
    normalizeStageName(testStatus.failingStage) ??
    getNextStageName(testStatus.passingThrough)
  );
}

function getStateActiveSubsetAfterTest(testStatus, state = null) {
  if (!isSliceDriverMode()) {
    return null;
  }
  const stage =
    getStateActiveStageAfterTest(testStatus) ??
    normalizeStageName(state?.activeStage) ??
    resolveActiveTestStage(state ?? {});
  return (
    normalizeTestSubset(testStatus?.targetSubset) ??
    normalizeTestSubset(state?.activeSubset) ??
    resolveActiveTestSubset(state ?? {}, stage)
  );
}

function getObjectiveTargetStage(testStatus) {
  return (
    normalizeStageName(testStatus?.targetStage) ??
    normalizeStageName(testStatus?.failingStage) ??
    getNextStageName(testStatus?.passingThrough)
  );
}

function getFirstStageName() {
  return TEST_STAGE_NAMES[0] ?? "pa1";
}

function getNextStageName(stageName) {
  const normalizedStage = normalizeStageName(stageName);
  if (!normalizedStage || TEST_STAGE_NAMES.length === 0) {
    return null;
  }
  const index = TEST_STAGE_NAMES.indexOf(normalizedStage);
  return index >= 0 && index + 1 < TEST_STAGE_NAMES.length
    ? TEST_STAGE_NAMES[index + 1]
    : null;
}

function getStageTestSubsets(stageName) {
  const stage = normalizeStageName(stageName);
  if (!stage) {
    return [];
  }
  if (CONFIG.testSubsets?.stages && Object.hasOwn(CONFIG.testSubsets.stages, stage)) {
    return CONFIG.testSubsets.stages[stage] ?? [];
  }
  if (CONFIG.testSubsets?.default?.length > 0) {
    return CONFIG.testSubsets.default;
  }
  if (CONFIG.autoTestSubsets) {
    return AUTO_TEST_SUBSETS.get(stage) ?? [];
  }
  return [];
}

function getFirstTestSubsetName(stageName) {
  return isSliceDriverMode() ? getStageTestSubsets(stageName)[0] ?? null : null;
}

function isFirstTestSubsetName(stageName, subsetName) {
  const subsets = getStageTestSubsets(stageName);
  if (subsets.length === 0) {
    return true;
  }
  const subset = getConfiguredTestSubsetName(stageName, subsetName) ?? normalizeTestSubset(subsetName);
  return subset ? subsets.indexOf(subset) === 0 : true;
}

function isLastTestSubsetName(stageName, subsetName) {
  const subsets = getStageTestSubsets(stageName);
  if (subsets.length === 0) {
    return true;
  }
  const subset = getConfiguredTestSubsetName(stageName, subsetName) ?? normalizeTestSubset(subsetName);
  return subset ? subsets.indexOf(subset) === subsets.length - 1 : true;
}

function getNextTestSubsetName(stageName, subsetName) {
  const subsets = getStageTestSubsets(stageName);
  if (subsets.length === 0) {
    return null;
  }
  const subset = getConfiguredTestSubsetName(stageName, subsetName) ?? normalizeTestSubset(subsetName);
  const index = subset ? subsets.indexOf(subset) : -1;
  return index >= 0 && index + 1 < subsets.length
    ? subsets[index + 1]
    : null;
}

function getPriorTestSubsetNames(stageName, subsetName) {
  const subsets = getStageTestSubsets(stageName);
  if (subsets.length === 0) {
    return [];
  }
  const subset = getConfiguredTestSubsetName(stageName, subsetName) ?? normalizeTestSubset(subsetName);
  const index = subset ? subsets.indexOf(subset) : -1;
  return index > 0 ? subsets.slice(0, index) : [];
}

function buildSliceInfo(stageName, subsetName) {
  const stage = normalizeStageName(stageName);
  const subset = getConfiguredTestSubsetName(stage, subsetName) ?? normalizeTestSubset(subsetName);
  const subsets = getStageTestSubsets(stage);
  if (!stage || !subset || subsets.length === 0) {
    return {};
  }
  const index = subsets.indexOf(subset);
  if (index < 0) {
    return {
      sliceCount: subsets.length,
    };
  }
  return {
    sliceIndex: index + 1,
    sliceCount: subsets.length,
  };
}

function getConfiguredTestSubsetName(stageName, subsetName) {
  const subsets = getStageTestSubsets(stageName);
  const subset = normalizeTestSubset(subsetName);
  if (!subset || subsets.length === 0) {
    return null;
  }
  if (subsets.includes(subset)) {
    return subset;
  }
  const requiredSubset = buildRequiredAutoTestSubset(subset);
  if (requiredSubset && subsets.includes(requiredSubset)) {
    return requiredSubset;
  }
  const requestedPatterns = splitTestSubsetPatterns(requiredSubset || subset);
  if (requestedPatterns.length === 0) {
    return null;
  }
  return subsets.find((candidate) => {
    const candidatePatterns = splitTestSubsetPatterns(candidate);
    return requestedPatterns.every((pattern) => candidatePatterns.includes(pattern));
  }) ?? null;
}

function buildPriorStageSubsetsCheckCommand(stageName, subsetName) {
  const stage = normalizeStageName(stageName);
  const subset = normalizeTestSubset(subsetName);
  return stage && subset
    ? `ralph:prior-stage-subsets ${stage} ${shellEscape(subset)}`
    : "ralph:prior-stage-subsets";
}

function getStagePrefixTestSubsetNames(stageName, subsetName) {
  const subsets = getStageTestSubsets(stageName);
  if (subsets.length === 0) {
    return [];
  }
  const subset = getConfiguredTestSubsetName(stageName, subsetName) ?? normalizeTestSubset(subsetName);
  const index = subset ? subsets.indexOf(subset) : -1;
  if (index >= 0) {
    return subsets.slice(0, index + 1);
  }
  return subset ? [subset] : [];
}

function buildStagePrefixTestSubset(stageName, subsetName) {
  const stage = normalizeStageName(stageName);
  if (!stage) {
    return "";
  }
  return getStagePrefixTestSubsetNames(stage, subsetName)
    .map((subset) => buildStageScopedTestSubset(stage, subset))
    .filter(Boolean)
    .join(" ");
}

function buildStagePrefixTestCommand(stageName, subsetName) {
  const stage = normalizeStageName(stageName);
  if (!stage) {
    return "";
  }
  const stagePrefixSubset = buildStagePrefixTestSubset(stage, subsetName);
  const globArg = stagePrefixSubset ? ` GLOB=${shellEscape(stagePrefixSubset)}` : "";
  return `make test-${stage}${globArg}`;
}

function splitTestSubsetPatterns(subsetName) {
  const subset = normalizeTestSubset(subsetName);
  return subset ? subset.split(/\s+/).map((entry) => entry.trim()).filter(Boolean) : [];
}

function buildStageScopedTestSubset(stageName, subsetName) {
  const stage = normalizeStageName(stageName);
  const patterns = splitTestSubsetPatterns(subsetName);
  if (!stage || patterns.length === 0) {
    return "";
  }
  return patterns
    .map((pattern) => pattern.startsWith(`${stage}/`) ? pattern : `${stage}/${pattern}`)
    .join(" ");
}

function normalizeStageName(stageName) {
  return typeof stageName === "string" && /^pa\d+$/.test(stageName) ? stageName : null;
}

function normalizeTestSubset(subsetName) {
  if (subsetName == null) {
    return null;
  }
  const text = String(subsetName).trim();
  if (!text) {
    return null;
  }
  if (/[\r\n\0]/.test(text)) {
    throw new Error(`Config test subset must not contain newline or NUL characters: ${JSON.stringify(text)}`);
  }
  return text;
}

function isSliceDriverMode() {
  return CONFIG?.driverMode === "slice";
}

function formatSubsetLabel(subsetName) {
  const subset = normalizeTestSubset(subsetName);
  if (!subset) {
    return "full-stage";
  }
  return subset.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "subset";
}

function formatTargetLabel(stageName, subsetName = null) {
  const stage = normalizeStageName(stageName) ?? "unknown-stage";
  const subset = normalizeTestSubset(subsetName);
  return subset ? `${stage} ${subset}` : `${stage} full-stage`;
}

function truncateGoalObjective(objective) {
  const maxChars = 4000;
  const chars = Array.from(objective.trim());
  if (chars.length <= maxChars) {
    return objective.trim();
  }
  return `${chars.slice(0, maxChars - 80).join("")}\n[goal objective truncated by Ralph]`;
}

function buildAppServerThreadStartParams(agentProfile = resolvePhaseAgentProfile(CONFIG.phases[0])) {
  const config = {
    features: { goals: true },
  };

  if (agentProfile.reasoningEffort) {
    config.model_reasoning_effort = agentProfile.reasoningEffort;
  }
  if (CONFIG.networkAccessEnabled != null) {
    config.sandbox_workspace_write = { network_access: CONFIG.networkAccessEnabled };
  }
  if (CONFIG.webSearchEnabled != null) {
    config.web_search = CONFIG.webSearchEnabled ? "live" : "disabled";
  }

  return {
    ...(agentProfile.model ? { model: agentProfile.model } : {}),
    cwd: CONFIG.workdir,
    approvalPolicy: CONFIG.approvalPolicy,
    sandbox: CONFIG.sandboxMode,
    config,
    serviceName: "ralph",
    threadSource: "user",
  };
}

function buildCodexOptions() {
  return {
    ...(CONFIG.codexPath ? { codexPathOverride: CONFIG.codexPath } : {}),
    ...(CONFIG.loopGoalsEnabled ? { config: { features: { goals: true } } } : {}),
  };
}

function createAgentBackend(provider = CONFIG.provider) {
  if (provider === "codex") {
    return new Codex(buildCodexOptions());
  }
  if (provider === "unreal") {
    return new UnrealAgent();
  }
  if (provider === "strands") {
    return new StrandsAgent();
  }
  if (provider === "agy") {
    return new AgyAgent();
  }
  if (provider === "antigravity") {
    return new Antigravity(buildAntigravityOptions());
  }
  if (provider === "claude") {
    return new Claude(buildClaudeOptions());
  }
  throw new Error(`Unsupported provider ${provider}`);
}

class UnrealAgent {
  startThread(options = {}) {
    return new UnrealAgentThread(options);
  }

  resumeThread(id, options = {}) {
    return new UnrealAgentThread(options, id);
  }
}

class UnrealAgentThread {
  constructor(threadOptions, id = null) {
    this.threadOptions = threadOptions;
    this._id = id ?? randomUUID();
  }

  get id() {
    return this._id;
  }

  async runStreamed(input, turnOptions = {}) {
    return { events: this.runStreamedInternal(input, turnOptions) };
  }

  async *runStreamedInternal(input, turnOptions = {}) {
    const { prompt } = normalizeCodexInput(input);
    const stateDir = CONFIG.unrealStateDir;
    await fs.mkdir(stateDir, { recursive: true });
    const child = spawnTracked(CONFIG.unrealPath, [
      "-workspace", this.threadOptions.workingDirectory,
      "-session-directory", path.join(stateDir, "sessions"),
      "-log-directory", path.join(stateDir, "logs"),
    ], {
      cwd: this.threadOptions.workingDirectory,
      env: { ...process.env, UNREAL_HARNESS_LLM_PROVIDER: "openai-codex" },
      isolateSession: true,
      isolationProvider: "unreal",
      isolationWritableDirs: [this.threadOptions.workingDirectory],
      limitResources: true,
      signal: turnOptions.signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const converter = new UnrealAgentEventConverter();
    const stderr = [];
    child.stderr?.on("data", (chunk) => {
      stderr.push(String(chunk));
      if (stderr.length > 40) stderr.shift();
    });
    let stdinError = null;
    child.stdin?.on("error", (error) => { stdinError = error; });
    const exit = new Promise((resolve) => {
      child.once("error", (error) => resolve({ error }));
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    child.stdin?.end(JSON.stringify({
      prompt,
      model: this.threadOptions.model,
      thinking_level: this.threadOptions.modelReasoningEffort ?? "high",
      session_id: this._id,
    }));
    yield { type: "thread.started", thread_id: this._id };
    for await (const line of readline.createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch (_) {
        converter.error = `Unreal Agent emitted invalid JSONL: ${line.slice(0, 200)}`;
        continue;
      }
      for (const event of converter.convert(record)) yield event;
    }
    const result = await exit;
    const sessionPath = path.join(stateDir, "sessions", `${this._id}.session.jsonl`);
    if (existsSync(sessionPath)) {
      for await (const line of readline.createInterface({
        input: createReadStream(sessionPath, { encoding: "utf8" }),
        crlfDelay: Infinity,
      })) {
        let record;
        try {
          record = JSON.parse(line);
        } catch (_) {
          continue;
        }
        for (const event of converter.completeFromSessionRecord(record)) yield event;
      }
    }
    const failure = result.error?.message ?? stdinError?.message ?? converter.error ??
      (result.code !== 0
        ? `Unreal Agent exited ${result.signal ?? result.code}: ${stderr.join("").trim().slice(-2000)}`
        : converter.responses === 0 ? "Unreal Agent returned no model response" : null);
    if (failure) {
      yield { type: "turn.failed", error: { message: failure } };
      return;
    }
    for (const event of converter.completePendingCommands()) yield event;
    yield { type: "turn.completed", usage: converter.usage };
  }
}

class AgyAgent {
  startThread(options = {}) {
    return new AgyThread(options);
  }

  resumeThread(id, options = {}) {
    return new AgyThread(options, id);
  }
}

class AgyThread {
  constructor(options, id = null) {
    this.options = options;
    this.id = id;
  }

  async runStreamed(input, options = {}) {
    return { events: this.runEvents(input, options) };
  }

  async *runEvents(input, { signal, goal, turnNumber }) {
    const { prompt, images } = normalizeCodexInput(input);
    if (images.length) throw new Error("agy turns currently accept text prompts only");
    const { workingDirectory, model, modelReasoningEffort, sandboxMode, approvalPolicy,
      networkAccessEnabled, webSearchEnabled, additionalDirectories = [] } = this.options;
    const args = [
      "--input-format", "stream-json", "--output-format", "stream-json",
      `--disable-slash-commands=${!goal}`, "--model", model,
    ];
    const effort = { minimal: "low", none: "low" }[modelReasoningEffort] ?? modelReasoningEffort;
    if (effort && !agyModelEffort(model)) args.push("--effort", effort);
    if (this.id) args.push("--conversation", this.id);
    for (const dir of additionalDirectories) args.push("--add-dir", dir);

    const readOnly = sandboxMode === "read-only";
    const sandboxed = sandboxMode !== "danger-full-access" || networkAccessEnabled === false;
    const settings = {};
    const deny = [];
    if (webSearchEnabled === false || networkAccessEnabled === false) {
      deny.push("read_url(*)", "execute_url(*)");
    }
    if (readOnly) deny.push("write_file(*)", "command(*)", "mcp(*)");
    if (deny.length) settings.permissions = { deny };
    if (readOnly) args.push("--mode", "plan");
    if (sandboxed) {
      args.push("--sandbox");
      settings.toolPermission = "proceed-in-sandbox";
    } else if (approvalPolicy === "never") {
      args.push("--dangerously-skip-permissions");
    } else {
      settings.toolPermission = "strict";
    }
    if (Object.keys(settings).length) args.push("--settings", JSON.stringify(settings));

    const child = spawnTracked(CONFIG.agyPath, args, {
      cwd: workingDirectory,
      isolateSession: true,
      isolationProvider: "agy",
      isolationWritableDirs: [workingDirectory],
      limitResources: true,
      signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const converter = new AgyEventConverter(model, this.id, { requireGoalCompletion: Boolean(goal) });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    let stdinError = null;
    child.stdin.on("error", (error) => { stdinError = error; });
    const exit = new Promise((resolve) => {
      child.once("error", (error) => resolve({ error }));
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    const content = goal ? `/goal ${goal.objective}\n\n${prompt}` : prompt;
    child.stdin.end(JSON.stringify({ event: "user", message: { content } }) + "\n");
    for await (const line of readline.createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        converter.error ??= `agy emitted invalid JSONL: ${line.slice(0, 200)}`;
        continue;
      }
      for (const event of converter.convert(record)) {
        if (event.type === "thread.started") this.id = event.thread_id;
        yield event;
      }
    }
    const result = await exit;
    const failure = result.error?.message ?? (result.code !== 0
      ? `agy exited ${result.signal ?? result.code}${stderr.trim() ? `: ${stderr.trim()}` : ""}`
      : stdinError?.message ?? null);
    const events = converter.finish(failure);
    const terminal = events.at(-1);
    if (terminal.type === "turn.failed") {
      terminal.error.exitCode = result.code;
      terminal.error.killedBySignal = result.signal;
    } else if (goal) {
      yield buildRalphGoalEventRecord({
        action: "complete",
        goal: { ...goal, threadId: this.id, status: "complete", updatedAt: new Date().toISOString() },
        threadId: this.id,
        turnNumber,
      }).event;
    }
    yield* events;
  }
}

class StrandsAgent {
  startThread(options = {}) {
    return new StrandsAgentThread(options);
  }

  resumeThread(id, options = {}) {
    return new StrandsAgentThread(options, id);
  }
}

class StrandsAgentThread {
  constructor(threadOptions, id = null) {
    this.threadOptions = threadOptions;
    this._id = id ?? randomUUID();
  }

  get id() {
    return this._id;
  }

  async runStreamed(input, turnOptions = {}) {
    return { events: this.runStreamedInternal(input, turnOptions) };
  }

  async *runStreamedInternal(input, turnOptions = {}) {
    const { prompt } = normalizeCodexInput(input);
    const sessionDir = path.join(CONFIG.strandsStateDir, "sessions");
    await fs.mkdir(sessionDir, { recursive: true });
    const { OPENAI_API_KEY: _unusedApiKey, ...subscriptionEnv } = process.env;
    const child = spawnTracked(process.execPath, [CONFIG.strandsPath], {
      cwd: this.threadOptions.workingDirectory,
      env: subscriptionEnv,
      isolateSession: true,
      isolationProvider: "strands",
      isolationWritableDirs: [this.threadOptions.workingDirectory],
      limitResources: true,
      signal: turnOptions.signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const converter = new StrandsAgentEventConverter();
    const stderr = [];
    child.stderr?.on("data", (chunk) => {
      stderr.push(String(chunk));
      if (stderr.length > 40) stderr.shift();
    });
    let stdinError = null;
    child.stdin?.on("error", (error) => { stdinError = error; });
    const exit = new Promise((resolve) => {
      child.once("error", (error) => resolve({ error }));
      child.once("close", (code, signal) => resolve({ code, signal }));
    });
    child.stdin?.end(JSON.stringify({
      prompt,
      model: this.threadOptions.model,
      effort: this.threadOptions.modelReasoningEffort ?? "high",
      webSearchEnabled: CONFIG.webSearchEnabled,
      codexPath: CONFIG.codexPath,
      sessionId: this._id,
      sessionDir,
    }));
    yield { type: "thread.started", thread_id: this._id };
    for await (const line of readline.createInterface({ input: child.stdout, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch (_) {
        converter.error = `Strands emitted invalid JSONL: ${line.slice(0, 200)}`;
        continue;
      }
      for (const event of converter.convert(record)) yield event;
    }
    const result = await exit;
    const failure = result.error?.message ?? stdinError?.message ?? converter.error ??
      (result.code !== 0
        ? `Strands exited ${result.signal ?? result.code}: ${stderr.join("").trim().slice(-2000)}`
        : !converter.completed ? "Strands returned no completion event" : null);
    if (failure) {
      for (const event of converter.completePending(failure)) yield event;
      yield { type: "turn.failed", error: { message: failure } };
      return;
    }
    yield { type: "turn.completed", usage: converter.usage };
  }
}

function buildClaudeOptions() {
  return {
    claudePath: CONFIG.claudePath,
  };
}

function buildAntigravityOptions() {
  return {
    pythonPath: CONFIG.antigravityPython,
    scriptPath: CONFIG.antigravityScriptPath,
    sdkPath: CONFIG.antigravitySdkPath,
    harnessPath: CONFIG.antigravityHarnessPath,
    saveDir: CONFIG.antigravitySaveDir,
    appDataDir: CONFIG.antigravityAppDataDir,
    skillsPaths: CONFIG.antigravitySkillsPaths,
    allowAll: CONFIG.antigravityAllowAll,
    structuredFinish: CONFIG.antigravityStructuredFinish,
    mockResponse: CONFIG.antigravityMockResponse,
    requestDelayMs: CONFIG.antigravityRequestDelayMs,
  };
}

class Codex {
  constructor(options = {}) {
    this.options = options;
    this.exec = new CodexExec({
      codexPath: options.codexPathOverride,
      configOverrides: options.config,
      env: options.env,
    });
  }

  startThread(options = {}) {
    return new CodexThread(this.exec, this.options, options);
  }

  resumeThread(id, options = {}) {
    return new CodexThread(this.exec, this.options, options, id);
  }
}

class CodexThread {
  constructor(exec, codexOptions, threadOptions, id = null) {
    this.exec = exec;
    this.codexOptions = codexOptions;
    this.threadOptions = threadOptions;
    this._id = id;
  }

  get id() {
    return this._id;
  }

  async runStreamed(input, turnOptions = {}) {
    return { events: this.runStreamedInternal(input, turnOptions) };
  }

  async *runStreamedInternal(input, turnOptions = {}) {
    const { prompt, images } = normalizeCodexInput(input);
    const events = this.exec.run({
      input: attachCodexToolResultMetadataPrompt(prompt),
      baseUrl: this.codexOptions.baseUrl,
      apiKey: this.codexOptions.apiKey,
      threadId: this._id,
      images,
      model: this.threadOptions.model,
      sandboxMode: this.threadOptions.sandboxMode,
      workingDirectory: this.threadOptions.workingDirectory,
      skipGitRepoCheck: this.threadOptions.skipGitRepoCheck,
      modelReasoningEffort: this.threadOptions.modelReasoningEffort,
      networkAccessEnabled: this.threadOptions.networkAccessEnabled,
      webSearchMode: this.threadOptions.webSearchMode,
      webSearchEnabled: this.threadOptions.webSearchEnabled,
      approvalPolicy: this.threadOptions.approvalPolicy,
      additionalDirectories: this.threadOptions.additionalDirectories,
      requireGoalCompletion: requiresCodexGoalCompletion(turnOptions.goal, "codex"),
      signal: turnOptions.signal,
    });

    for await (const line of events) {
      let event;
      try {
        event = JSON.parse(line);
      } catch (error) {
        throw new Error(`Failed to parse Codex JSON event: ${line}`, { cause: error });
      }
      if (event.type === "thread.started") {
        this._id = event.thread_id;
      }
      yield event;
    }
  }
}

class AsyncLineQueue {
  constructor() {
    this.values = [];
    this.waiters = [];
    this.closed = false;
    this.error = null;
  }

  push(value) {
    if (this.closed || this.error) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value, done: false });
      return;
    }
    this.values.push(value);
  }

  close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter.resolve({ value: undefined, done: true });
    }
  }

  fail(error) {
    if (this.error) {
      return;
    }
    this.error = error;
    for (const waiter of this.waiters.splice(0)) {
      waiter.reject(error);
    }
  }

  next() {
    if (this.values.length > 0) {
      return Promise.resolve({ value: this.values.shift(), done: false });
    }
    if (this.error) {
      return Promise.reject(this.error);
    }
    if (this.closed) {
      return Promise.resolve({ value: undefined, done: true });
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  [Symbol.asyncIterator]() {
    return this;
  }
}

class CodexExec {
  constructor({ codexPath, configOverrides, env }) {
    this.codexPath = codexPath || "codex";
    this.configOverrides = configOverrides;
    this.envOverride = env;
  }

  async *run(args) {
    if (args.requireGoalCompletion) {
      yield* this.runGoalHost(args);
      return;
    }
    const commandArgs = ["exec", "--json"];
    appendSerializedConfigOverrides(commandArgs, this.configOverrides);
    if (args.baseUrl) {
      commandArgs.push("--config", `openai_base_url=${toTomlValue(args.baseUrl, "openai_base_url")}`);
    }
    if (args.model) {
      commandArgs.push("--model", args.model);
    }
    if (args.sandboxMode) {
      commandArgs.push("--sandbox", args.sandboxMode);
    }
    if (args.workingDirectory) {
      commandArgs.push("--cd", args.workingDirectory);
    }
    if (args.additionalDirectories?.length) {
      for (const directory of args.additionalDirectories) {
        commandArgs.push("--add-dir", directory);
      }
    }
    if (args.skipGitRepoCheck) {
      commandArgs.push("--skip-git-repo-check");
    }
    if (args.modelReasoningEffort) {
      commandArgs.push(
        "--config",
        `model_reasoning_effort=${toTomlValue(args.modelReasoningEffort, "model_reasoning_effort")}`,
      );
    }
    if (args.networkAccessEnabled !== undefined) {
      commandArgs.push(
        "--config",
        `sandbox_workspace_write.network_access=${toTomlValue(
          args.networkAccessEnabled,
          "sandbox_workspace_write.network_access",
        )}`,
      );
    }
    if (args.webSearchMode) {
      commandArgs.push("--config", `web_search=${toTomlValue(args.webSearchMode, "web_search")}`);
    } else if (args.webSearchEnabled === true) {
      commandArgs.push("--config", `web_search=${toTomlValue("live", "web_search")}`);
    } else if (args.webSearchEnabled === false) {
      commandArgs.push("--config", `web_search=${toTomlValue("disabled", "web_search")}`);
    }
    if (args.approvalPolicy) {
      commandArgs.push(
        "--config",
        `approval_policy=${toTomlValue(args.approvalPolicy, "approval_policy")}`,
      );
    }
    if (args.threadId) {
      commandArgs.push("resume", args.threadId);
    }
    if (args.images?.length) {
      for (const image of args.images) {
        commandArgs.push("--image", image);
      }
    }

    const env = buildCodexExecEnv(this.envOverride, args.apiKey);
    const child = spawnTracked(this.codexPath, commandArgs, {
      env,
      isolateSession: true,
      isolationProvider: "codex",
      limitResources: true,
      isolationWritableDirs: [
        args.workingDirectory,
        ...(args.additionalDirectories ?? []),
      ],
      signal: args.signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const startedAtMs = Date.now();
    let expectedTaskCompleteTermination = false;
    let codexSessionFailure = null;
    const stopTaskCompleteWatcher = args.threadId
      ? watchCodexSessionTaskComplete(args.threadId, startedAtMs, (result) => {
          expectedTaskCompleteTermination = true;
          if (result?.status === "incomplete") {
            codexSessionFailure = new Error(
              result.reason ?? "Codex task ended before the loop goal completed.",
            );
            codexSessionFailure.codexIncompleteTask = true;
            codexSessionFailure.threadId = args.threadId;
          } else if (result?.status === "usage_limit") {
            codexSessionFailure = new Error(
              result.message ?? "Codex usage limit was reached.",
            );
            codexSessionFailure.codexUsageLimit = true;
            codexSessionFailure.codexErrorInfo = result.codexErrorInfo ?? null;
            codexSessionFailure.threadId = args.threadId;
          } else if (result?.status === "safety_stop") {
            codexSessionFailure = new Error(
              result.message ?? "Codex stopped the turn for safety policy.",
            );
            codexSessionFailure.safetyStop = true;
            codexSessionFailure.codexErrorInfo = result.codexErrorInfo ?? null;
            codexSessionFailure.threadId = args.threadId;
          } else if (result?.status === "goal_stopped") {
            codexSessionFailure = new Error(result.reason);
            codexSessionFailure.threadId = args.threadId;
          }
          terminateChildProcess(child, "SIGTERM");
        }, { requireGoalCompletion: args.requireGoalCompletion })
      : null;
    let spawnError = null;
    child.once("error", (error) => {
      spawnError = error;
    });
    if (!child.stdin || !child.stdout) {
      terminateChildProcess(child);
      await cleanupChildResourceScope(child);
      throw new Error("Codex exec did not expose stdio pipes");
    }

    const stderrChunks = [];
    child.stderr?.on("data", (chunk) => {
      stderrChunks.push(chunk);
      if (stderrChunks.length > 40) {
        stderrChunks.splice(0, stderrChunks.length - 40);
      }
    });

    const exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        resolve({ code, signal });
      });
    });
    const rl = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    });

    child.stdin.write(args.input ?? "");
    child.stdin.end();

    const lineQueue = new AsyncLineQueue();
    const seenEventKeys = new Set();
    let threadStartedOnStdout = false;
    let stdoutNonThreadEventCount = 0;
    let lastStdoutEventMs = Date.now();
    let sessionTailer = null;
    let fallbackActivated = false;
    let fallbackStdoutItemNoticeLogged = false;

    const pushStdoutLine = (line) => {
      let event = null;
      try {
        event = JSON.parse(line);
      } catch (_) {
        lineQueue.push(line);
        return;
      }

      if (event.type === "thread.started") {
        threadStartedOnStdout = true;
      } else {
        stdoutNonThreadEventCount += 1;
      }
      lastStdoutEventMs = Date.now();
      if (
        fallbackActivated &&
        event.type?.startsWith?.("item.") &&
        !fallbackStdoutItemNoticeLogged
      ) {
        fallbackStdoutItemNoticeLogged = true;
        log(
          "Codex resume stdout emitted item events while session backfill is active; " +
            "using the richer session-log item stream.",
        );
      }
      if (fallbackActivated && event.type?.startsWith?.("item.")) {
        // Recent Codex clients stream resumed item events on stdout while also
        // recording richer custom-tool and patch events in the session log.
        // Their provider IDs differ, so identity-key dedupe cannot recognize
        // them as the same command or file change. Keep lifecycle and error
        // events from stdout, but let the session tailer own display items.
        return;
      }

      const key = codexEventKey(event);
      if (seenEventKeys.has(key)) {
        return;
      }
      seenEventKeys.add(key);
      lineQueue.push(line);
    };

    const startSessionFallback = () => {
      if (fallbackActivated || !args.threadId) {
        return;
      }
      fallbackActivated = true;
      log(
        `Codex resume session backfill active for ${args.threadId}`,
      );
      sessionTailer = createCodexSessionTailer({
        codexDir: CODEX_DIR,
        threadId: args.threadId,
        sinceMs: startedAtMs - 1000,
        pollMs: CODEX_RESUME_SESSION_FALLBACK_POLL_MS,
        seenKeys: seenEventKeys,
        onEvent: (event) => {
          lineQueue.push(JSON.stringify(event));
        },
        onError: (error) => {
          log(`Codex session fallback read failed: ${error.message}`);
        },
      });
      sessionTailer.start();
    };

    if (args.threadId) {
      startSessionFallback();
    }

    const fallbackTimer = args.threadId
      ? setInterval(() => {
          if (
            threadStartedOnStdout &&
            stdoutNonThreadEventCount === 0 &&
            Date.now() - lastStdoutEventMs >= CODEX_RESUME_STDOUT_SILENCE_MS
          ) {
            startSessionFallback();
          }
        }, Math.min(1000, CODEX_RESUME_STDOUT_SILENCE_MS))
      : null;
    fallbackTimer?.unref?.();

    const stdoutTask = (async () => {
      for await (const line of rl) {
        if (line.trim()) {
          pushStdoutLine(line);
        }
      }
    })();

    const completionTask = (async () => {
      try {
        await stdoutTask;
        if (spawnError) {
          throw spawnError;
        }
        const { code, signal } = await exitPromise;
        await cleanupChildResourceScope(child);
        if (args.threadId && stdoutNonThreadEventCount === 0) {
          startSessionFallback();
        }
        await sessionTailer?.flush();
        if (codexSessionFailure) {
          throw codexSessionFailure;
        }
        if ((code !== 0 || signal) && !expectedTaskCompleteTermination) {
          const detail = signal ? `signal ${signal}` : `code ${code ?? 1}`;
          throw agentExitError(`Codex exec exited with ${detail}: ${Buffer.concat(stderrChunks).toString("utf8")}`, signal, code);
        }
        lineQueue.close();
      } catch (error) {
        lineQueue.fail(error);
      }
    })();

    try {
      for await (const line of lineQueue) {
        yield line;
      }
      await completionTask;
    } finally {
      fallbackTimer && clearInterval(fallbackTimer);
      sessionTailer?.stop();
      stopTaskCompleteWatcher?.();
      rl.close();
      terminateChildProcess(child);
      await cleanupChildResourceScope(child);
    }
  }

  async *runGoalHost(args) {
    if (!args.threadId) throw new Error("Native Codex goals require a persisted thread id.");
    const config = { ...this.configOverrides };
    if (args.modelReasoningEffort) config.model_reasoning_effort = args.modelReasoningEffort;
    if (args.baseUrl) config.openai_base_url = args.baseUrl;
    if (args.networkAccessEnabled != null) {
      config.sandbox_workspace_write = { network_access: args.networkAccessEnabled };
    }
    if (args.additionalDirectories?.length) {
      config.sandbox_workspace_write = { ...config.sandbox_workspace_write, writable_roots: args.additionalDirectories };
    }
    if (args.webSearchMode || args.webSearchEnabled != null) {
      config.web_search = args.webSearchMode ?? (args.webSearchEnabled ? "live" : "disabled");
    }
    const client = new CodexAppServerClient({
      codexPath: this.codexPath,
      configOverrides: config,
      spawnOptions: {
        cwd: args.workingDirectory || process.cwd(),
        env: buildCodexExecEnv(this.envOverride, args.apiKey),
        isolateSession: true,
        isolationProvider: "codex",
        limitResources: true,
        isolationWritableDirs: [args.workingDirectory, ...(args.additionalDirectories ?? [])],
        signal: args.signal,
      },
    });
    const queue = new AsyncLineQueue();
    // Reuse the same session converter as exec: one owner for tool chunks,
    // subagent calls, messages and usage. RPC notifications own lifecycle only.
    const tailer = createCodexSessionTailer({
      codexDir: CODEX_DIR, threadId: args.threadId, sinceMs: Date.now(),
      onEvent: (event) => queue.push(JSON.stringify(event)),
      onError: (error) => queue.fail(error),
    });
    tailer.start();
    log(`Keeping a Codex app-server execution host for goal thread ${args.threadId}`);
    const task = (async () => {
      try {
        await runCodexGoalHost({
          client, threadId: args.threadId,
          resumeParams: {
            model: args.model, cwd: args.workingDirectory,
            approvalPolicy: args.approvalPolicy, sandbox: args.sandboxMode, config,
          },
          input: [{ type: "text", text: args.input },
            ...(args.images ?? []).map((imagePath) => ({ type: "localImage", path: imagePath }))],
          onEvent: (event) => queue.push(JSON.stringify(event)),
          continuationPrompt: buildCodexIncompleteTaskContinuationPrompt(),
          continuationMax: codexIncompleteTaskRetryMax(),
        });
        await tailer.flush();
        queue.push(JSON.stringify({ type: "turn.completed", usage: null }));
        queue.close();
      } catch (error) {
        await tailer.flush().catch(() => {});
        queue.fail(error);
      }
    })();
    try {
      for await (const line of queue) yield line;
      await task;
    } finally {
      tailer.stop();
      await client.close();
      await task;
    }
  }
}

class Claude {
  constructor(options = {}) {
    this.options = options;
    this.exec = new ClaudeExec(options);
  }

  startThread(options = {}) {
    return new ClaudeThread(this.exec, this.options, options);
  }

  resumeThread(id, options = {}) {
    return new ClaudeThread(this.exec, this.options, options, id);
  }
}

class ClaudeThread {
  constructor(exec, claudeOptions, threadOptions, id = null) {
    this.exec = exec;
    this.claudeOptions = claudeOptions;
    this.threadOptions = threadOptions;
    this._id = id;
    // Cumulative session token counters, mirroring Codex's session token_count
    // records so the viz can show usage while a turn is still running.
    this._usageBase = emptyCodexUsage();
    this._turnAccruedUsage = emptyCodexUsage();
    this._usageByMessage = new Map();
  }

  get id() {
    return this._id;
  }

  async runStreamed(input, turnOptions = {}) {
    return { events: this.runStreamedInternal(input, turnOptions) };
  }

  async *runStreamedInternal(input, turnOptions = {}) {
    const { prompt } = normalizeCodexInput(input);
    const goal = turnOptions.goal ?? null;
    let message = prompt;
    let goalCommand = null;
    let appendSystemPrompt = null;
    if (goal?.objective) {
      // `/goal <condition>` installs a graded stop hook that keeps the agent
      // working until the condition is judged complete, then auto-clears. The
      // condition is limited to 4000 characters, so only the goal objective
      // goes there; the detailed turn instructions ride along as appended
      // system instructions (the goal objective must therefore be
      // self-contained enough for the grader, e.g. include the exit criteria).
      goalCommand = `/goal ${truncateClaudeGoalCondition(goal.objective)}`;
      message = goalCommand;
      appendSystemPrompt = [
        "Ralph is the outer automation loop. The active /goal is Ralph's loop",
        "goal for this turn, and the turn instructions below are mandatory",
        "parts of that goal. Follow them exactly.",
        "",
        "## Turn Instructions",
        "",
        prompt,
      ].join("\n");
      if (this._id) {
        const execArgs = {
          threadId: this._id,
          model: this.threadOptions.model,
          workingDirectory: this.threadOptions.workingDirectory,
          signal: turnOptions.signal,
        };
        if (turnOptions.continueSession) {
          log(`Replacing interrupted loop goal in session ${this._id} with refreshed criteria`);
        }
        // Clear any leftover loop goal before installing the freshly rendered
        // one. This is also required on --continue: prompt templates, checks,
        // and baselines may have changed while Ralph was stopped, so retaining
        // the session's old goal could contradict the refreshed instructions.
        await this.exec.clearGoal(execArgs);
      }
    }

    const shared = {
      started: false,
      pendingToolUses: new Map(),
      latestGoalStatus: null,
      goalFeedback: new ClaudeGoalFeedback(this.threadOptions.claudeGoalCompactionWindowMs),
      lastAssistantStopReason: null,
    };
    let attemptInput = message;
    let limitRetries = 0;
    let incompleteGoalRetries = 0;
    while (true) {
      const attemptSystemPrompt = shared.goalFeedback.withFeedback(appendSystemPrompt);
      const attempt = yield* this.runAttempt(attemptInput, attemptSystemPrompt, turnOptions, shared);
      if (attempt.goalCompactionRequested) {
        incompleteGoalRetries += 1;
        if (incompleteGoalRetries > CLAUDE_INCOMPLETE_GOAL_RETRY_MAX) {
          yield {
            type: "turn.failed",
            error: {
              message:
                `Claude requested incomplete-goal compaction more than ` +
                `${CLAUDE_INCOMPLETE_GOAL_RETRY_MAX} times.`,
            },
          };
          return;
        }

        const compactArgs = {
          threadId: this._id,
          model: this.threadOptions.model,
          modelReasoningEffort: this.threadOptions.modelReasoningEffort,
          webSearchEnabled: this.threadOptions.webSearchEnabled,
          workingDirectory: this.threadOptions.workingDirectory,
          additionalDirectories: this.threadOptions.additionalDirectories,
          signal: turnOptions.signal,
        };
        const reason = attempt.goalStatus?.reason ?? "";
        log(
          `Claude stop hook rejected two responses ${attempt.rejectionIntervalMs}ms apart; compacting session ${this._id} ` +
            `before continuing (attempt ${incompleteGoalRetries}/${CLAUDE_INCOMPLETE_GOAL_RETRY_MAX})`,
        );
        yield {
          type: "claude.compaction_started",
          thread_id: this._id,
          trigger: "incomplete_goal",
          attempt: incompleteGoalRetries,
          rejection_interval_ms: attempt.rejectionIntervalMs,
          reason,
        };

        this.settleAccruedUsage();
        try {
          await this.exec.clearGoal(compactArgs, { required: true });
          const compactResult = await this.exec.compact(compactArgs);
          const compactUsage = claudeUsageToCodexShape(
            compactResult.usage,
            compactResult.totalCostUsd,
          );
          this._usageBase = addCodexUsage(this._usageBase, compactUsage);
          yield {
            type: "codex.session.token_count",
            thread_id: this._id,
            usage: { ...this._usageBase },
          };
          yield {
            type: "claude.compaction_completed",
            thread_id: this._id,
            trigger: "incomplete_goal",
            attempt: incompleteGoalRetries,
            boundary_observed: true,
            compact_metadata: compactResult.compactMetadata,
            usage: compactUsage,
          };
        } catch (error) {
          const errorMessage = formatErrorMessage(error);
          yield {
            type: "claude.compaction_failed",
            thread_id: this._id,
            trigger: "incomplete_goal",
            attempt: incompleteGoalRetries,
            error: { message: errorMessage },
          };
          yield {
            type: "turn.failed",
            error: { message: `Claude incomplete-goal compaction failed: ${errorMessage}` },
          };
          return;
        }

        shared.latestGoalStatus = null;
        shared.goalFeedback.resetWindow();
        attemptInput = goalCommand;
        continue;
      }
      if (attempt.goalIncomplete) {
        incompleteGoalRetries += 1;
        if (incompleteGoalRetries > CLAUDE_INCOMPLETE_GOAL_RETRY_MAX) {
          yield {
            type: "turn.failed",
            error: {
              message:
                `Claude ended with an incomplete loop goal after ${CLAUDE_INCOMPLETE_GOAL_RETRY_MAX} ` +
                "resume attempts.",
            },
          };
          return;
        }
        log(
          `Claude ended while loop goal was incomplete; resuming session ${this._id ?? "(unknown)"} ` +
            `(attempt ${incompleteGoalRetries}/${CLAUDE_INCOMPLETE_GOAL_RETRY_MAX})`,
        );
        yield {
          type: "claude.goal_continue",
          thread_id: this._id,
          attempt: incompleteGoalRetries,
          reason: attempt.goalStatus?.reason ?? "",
        };
        attemptInput =
          "Ralph observed that your active /goal was still incomplete when you ended your response. " +
          "Continue the same Ralph loop goal from the current repository state. Do not hand control " +
          "back until the required exit criteria pass or you are blocked by an external condition.";
        continue;
      }
      if (!attempt.limitMessage) {
        return;
      }

      limitRetries += 1;
      if (limitRetries > CLAUDE_LIMIT_RETRY_MAX) {
        yield {
          type: "turn.failed",
          error: {
            message:
              `Claude usage limit persisted after ${CLAUDE_LIMIT_RETRY_MAX} resume attempts: ` +
              attempt.limitMessage,
          },
        };
        return;
      }

      const waitMs = claudeLimitWaitMs(attempt.rateLimitInfo);
      const pendingWait = await beginPersistedProviderLimitWait({
        provider: "claude",
        threadId: this._id,
        turnNumber: turnOptions.turnNumber,
        waitMs,
        message: attempt.limitMessage,
        attempt: limitRetries,
        reason: "usage_limit",
      });
      log(
        `Claude usage limit hit (${previewText(attempt.limitMessage)}); waiting ` +
          `${Math.ceil(waitMs / 60000)}m before resuming ` +
          `${this._id ? `session ${this._id}` : "with the original prompt"} ` +
          `(attempt ${limitRetries}/${CLAUDE_LIMIT_RETRY_MAX})`,
      );
      // Recorded so duration accounting can exclude the wait from turn time.
      yield {
        type: "claude.limit_wait",
        thread_id: this._id,
        wait_ms: waitMs,
        resume_at: pendingWait.resumeAt,
        message: attempt.limitMessage,
      };
      await sleepMs(waitMs);
      await finishPersistedProviderLimitWait(pendingWait);
      if (this._id) {
        // Resume the same session with a continuation nudge. The loop goal is
        // still active in the session, so the stop hook keeps enforcing it,
        // and the appended system instructions are already part of the session.
        attemptInput =
          "Ralph paused this session because the Claude usage limit was hit. " +
          "The limit window has passed; continue the active goal from where you left off.";
      }
    }
  }

  async *runAttempt(attemptInput, appendSystemPrompt, turnOptions, shared) {
    const lines = this.exec.run({
      input: attemptInput,
      appendSystemPrompt,
      threadId: this._id,
      model: this.threadOptions.model,
      modelReasoningEffort: this.threadOptions.modelReasoningEffort,
      webSearchEnabled: this.threadOptions.webSearchEnabled,
      workingDirectory: this.threadOptions.workingDirectory,
      additionalDirectories: this.threadOptions.additionalDirectories,
      signal: turnOptions.signal,
    });

    let lastThinkingLogAt = 0;
    let rateLimitInfo = null;
    let sawModelActivity = false;
    let rootMessageId = null;
    for await (const line of lines) {
      let event;
      try {
        event = JSON.parse(line);
      } catch (error) {
        throw new Error(`Failed to parse Claude JSON event: ${line}`, { cause: error });
      }
      const messageDelta = event.type === "stream_event" && event.event?.type === "message_delta"
        ? event.event : null;
      if (event.type === "stream_event" && !event.parent_tool_use_id && event.event?.type === "message_start") {
        rootMessageId = event.event.message?.id ?? null;
      }
      if (event.type === "stream_event" && !messageDelta) continue;
      if (event.type === "rate_limit_event" && event.rate_limit_info) {
        rateLimitInfo = event.rate_limit_info;
        continue;
      }
      if (event.type === "system" && event.subtype === "thinking_tokens") {
        // Fable omits thinking text, so long thinking stretches would otherwise
        // look like a stall. Log a throttled heartbeat instead of an event.
        const now = Date.now();
        if (now - lastThinkingLogAt >= 30000) {
          lastThinkingLogAt = now;
          log(`Claude is thinking (~${event.estimated_tokens ?? "?"} tokens so far)`);
        }
        continue;
      }
      const limitMessage = claudeUsageLimitMessage(event);
      if (limitMessage) {
        // Returning early skips the exec exit-code check; the caller waits for
        // the limit window to pass and resumes the same session.
        return { limitMessage, rateLimitInfo };
      }
      if (event.type === "system" && event.subtype === "compact_boundary" && !event.parent_tool_use_id) {
        shared.goalFeedback.resetWindow();
        sawModelActivity = false;
      }
      if (event.type === "assistant" && !event.parent_tool_use_id && event.message?.model !== "<synthetic>") {
        // A native retry can succeed without a new goal_status attachment.
        // The prior rejection applies only to the response that it graded.
        shared.latestGoalStatus = null;
        sawModelActivity = true;
      }
      if (event.type === "assistant" && !event.parent_tool_use_id) {
        shared.lastAssistantStopReason = event.message?.stop_reason ?? null;
      }
      const requestUsage = messageDelta?.usage ?? (event.type === "assistant" &&
        event.message?.model !== "<synthetic>" ? event.message?.usage : null);
      if (!event.parent_tool_use_id && requestUsage) {
        // Assistant blocks often carry the message-start estimate. Apply the
        // completed message's cumulative usage to the same API message ID.
        const messageId = messageDelta ? event.api_message_id ?? rootMessageId
          : event.message?.id ?? event.request_id;
        const previous = this._usageByMessage.get(messageId);
        if (messageDelta ? messageId : !previous) {
          const current = { ...previous, ...requestUsage };
          if (messageId) this._usageByMessage.set(messageId, current);
          const delta = claudeUsageToCodexShape(current);
          const credited = claudeUsageToCodexShape(previous);
          for (const key of Object.keys(delta)) {
            delta[key] -= credited[key];
          }
          if (Object.values(delta).some((value) => value !== 0)) {
            this._turnAccruedUsage = addCodexUsage(this._turnAccruedUsage, delta);
            yield {
              type: "codex.session.token_count",
              thread_id: this._id,
              usage: addCodexUsage(this._usageBase, this._turnAccruedUsage),
            };
          }
        }
      }
      if (event.type === "result" && !event.is_error && event.subtype === "success") {
        this._usageBase = addCodexUsage(this._usageBase, claudeUsageToCodexShape(event.usage));
        this._turnAccruedUsage = emptyCodexUsage();
        this._usageByMessage.clear();
        yield {
          type: "codex.session.token_count",
          thread_id: this._id,
          usage: { ...this._usageBase },
        };
      }
      const sessionId = typeof event.session_id === "string" ? event.session_id : null;
      if (sessionId && !this._id) {
        this._id = sessionId;
      }
      if (sessionId && !shared.started) {
        shared.started = true;
        yield { type: "thread.started", thread_id: sessionId };
        yield { type: "turn.started", thread_id: sessionId };
      }
      const stopHookFeedback = !event.parent_tool_use_id && claudeStopHookFeedback(event);
      if (stopHookFeedback) {
        // Claude 2.1.206 writes the authoritative goal_status attachment only
        // to the session transcript. Its live stream carries this injected
        // user event instead, so treat it as the same incomplete verdict.
        shared.latestGoalStatus = {
          status: "incomplete",
          reason: stopHookFeedback.reason,
          condition: "",
        };
      }
      if (
        event.type === "result" &&
        !event.is_error &&
        event.subtype === "success" &&
        event.stop_reason !== "refusal" &&
        shared.lastAssistantStopReason !== "refusal" &&
        CONFIG.loopGoalsEnabled &&
        shared.latestGoalStatus?.status === "incomplete"
      ) {
        return { limitMessage: null, rateLimitInfo, goalIncomplete: true, goalStatus: shared.latestGoalStatus };
      }
      const rejectedStop =
        Boolean(turnOptions.goal?.objective) &&
        !event.parent_tool_use_id &&
        sawModelActivity &&
        shared.lastAssistantStopReason !== "refusal" &&
        (Boolean(stopHookFeedback) || (
          event.type === "attachment" &&
          event.attachment?.type === "goal_status" &&
          !event.attachment.sentinel &&
          event.attachment.met === false
        ));
      yield* translateClaudeEvent(event, shared);
      if (rejectedStop) {
        // Some CLIs emit both injected feedback and a goal_status attachment
        // for one stop. Require another root response before counting again.
        sawModelActivity = false;
        const rejectionIntervalMs = shared.goalFeedback.record(shared.latestGoalStatus.reason);
        if (!this.threadOptions.claudeCompactOnIncompleteGoal || !this._id || rejectionIntervalMs === null) {
          log("Claude stop hook rejected the response; allowing Claude to continue with the feedback.");
          continue;
        }
        return {
          limitMessage: null,
          rateLimitInfo,
          goalCompactionRequested: true,
          rejectionIntervalMs,
          goalStatus: shared.latestGoalStatus,
        };
      }
    }
    return { limitMessage: null, rateLimitInfo, goalIncomplete: false };
  }

  settleAccruedUsage() {
    this._usageBase = addCodexUsage(this._usageBase, this._turnAccruedUsage);
    this._turnAccruedUsage = emptyCodexUsage();
    this._usageByMessage.clear();
  }
}

function claudeStopHookFeedback(event) {
  if (event?.type !== "user") {
    return null;
  }
  const content = event.message?.content;
  const texts = typeof content === "string"
    ? [content]
    : Array.isArray(content)
      ? content.filter((block) => block?.type === "text").map((block) => block.text)
      : [];
  const text = texts.find((value) =>
    typeof value === "string" && value.trimStart().startsWith("Stop hook feedback:"));
  if (!text) {
    return null;
  }
  return { reason: claudeGoalRejectionReason(text) };
}

function claudeUsageLimitMessage(event) {
  if (event?.type !== "result" || (!event.is_error && event.subtype === "success")) {
    return null;
  }
  const message = typeof event.result === "string" ? event.result : "";
  return /\bhit your\b.*\blimit\b/i.test(message) ? message : null;
}

function claudeLimitWaitMs(rateLimitInfo) {
  const resetsAtMs = Number(rateLimitInfo?.resetsAt) * 1000;
  if (Number.isFinite(resetsAtMs) && resetsAtMs > Date.now()) {
    const wait = resetsAtMs - Date.now() + CLAUDE_LIMIT_RESET_BUFFER_MS;
    return Math.min(Math.max(wait, CLAUDE_LIMIT_MIN_WAIT_MS), CLAUDE_LIMIT_MAX_WAIT_MS);
  }
  return CLAUDE_LIMIT_FALLBACK_WAIT_MS;
}

async function beginPersistedProviderLimitWait({
  provider,
  threadId,
  turnNumber = null,
  waitMs,
  message,
  attempt,
  reason = "usage_limit",
}) {
  const startedAtMs = Date.now();
  return writePersistedLimitWait(LIMIT_WAIT_PATH, {
    id: randomUUID(),
    provider,
    reason,
    threadId,
    turnNumber,
    attempt,
    startedAt: new Date(startedAtMs).toISOString(),
    resumeAt: new Date(startedAtMs + waitMs).toISOString(),
    message,
  });
}

async function finishPersistedProviderLimitWait(wait) {
  await clearPersistedLimitWait(LIMIT_WAIT_PATH, wait?.id ?? null);
}

async function handlePersistedProviderLimitWait(state, activeProvider = CONFIG.provider) {
  const wait = await readPersistedLimitWait(LIMIT_WAIT_PATH);
  if (!wait) {
    return null;
  }

  const turnNumber = wait.turnNumber ?? state.activeTurn?.turnNumber ??
    (Number.isInteger(state.turnsCompleted) ? state.turnsCompleted + 1 : null);
  const ignoreWait = process.argv.includes("--ignore-limit-wait") ||
    parseBoolean(process.env.RALPH_IGNORE_LIMIT_WAIT, false);
  const providerChanged = Boolean(wait.provider && wait.provider !== activeProvider);
  if (ignoreWait || providerChanged) {
    const reason = providerChanged ? "provider_changed" : "operator_override";
    log(
      `${providerChanged ? `Persisted ${wait.provider} limit wait does not apply to ${activeProvider}` :
        "Ignoring persisted provider limit wait by request"}; retrying immediately.`,
    );
    await appendRalphEventRecord(buildRalphLimitWaitBypassEventRecord({
      provider: wait.provider ?? activeProvider,
      threadId: wait.threadId ?? state.threadId ?? null,
      turnNumber,
      reason,
      resumeAt: wait.resumeAt,
    }));
    await finishPersistedProviderLimitWait(wait);
    return {
      threadId: providerChanged ? null : wait.threadId ?? state.threadId ?? null,
      turnNumber,
      bypassed: true,
    };
  }

  const remainingMs = Math.max(0, Date.parse(wait.resumeAt) - Date.now());
  if (remainingMs > 0) {
    log(
      `${formatProviderLabel(wait.provider ?? activeProvider)} usage limit wait remains active until ` +
        `${wait.resumeAt}; sleeping ${formatDurationForLog(remainingMs)} before resuming the interrupted turn.`,
    );
    await sleepMs(remainingMs);
  } else {
    log(
      `Persisted ${formatProviderLabel(wait.provider ?? activeProvider)} usage limit has expired; ` +
        "resuming the interrupted turn.",
    );
  }
  await finishPersistedProviderLimitWait(wait);
  return {
    threadId: wait.threadId ?? state.threadId ?? null,
    turnNumber,
    bypassed: false,
  };
}

function sleepMs(durationMs) {
  return new Promise((resolve) => {
    setTimeout(resolve, durationMs);
  });
}

function* translateClaudeEvent(event, shared) {
  const pendingToolUses = shared.pendingToolUses;
  // Events with a parent_tool_use_id come from subagent (Task) internals; the
  // Task call itself surfaces as a normal tool_use/tool_result pair.
  if (event.parent_tool_use_id) {
    return;
  }

  if (event.type === "attachment" && event.attachment?.type === "goal_status") {
    const met = event.attachment.met === true;
    shared.latestGoalStatus = {
      status: met ? "complete" : "incomplete",
      reason: typeof event.attachment.reason === "string" ? event.attachment.reason : "",
      condition: typeof event.attachment.condition === "string" ? event.attachment.condition : "",
    };
    yield {
      type: "claude.goal_status",
      status: shared.latestGoalStatus.status,
      met,
      reason: shared.latestGoalStatus.reason,
      condition: shared.latestGoalStatus.condition,
    };
    return;
  }

  const notification = parseClaudeTaskNotification(event);
  if (notification) {
    const pending = pendingToolUses.get(notification.id);
    pendingToolUses.delete(notification.id);
    yield {
      type: "item.completed",
      item: {
        ...(pending ? claudeSubagentStartItem({ id: notification.id, input: pending.input }) : {}),
        ...notification,
      },
    };
    return;
  }

  if (event.type === "assistant" && Array.isArray(event.message?.content)) {
    for (const block of event.message.content) {
      if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
        yield {
          type: "item.completed",
          item: { id: `${event.uuid ?? event.message?.id ?? "claude"}-thinking`, type: "reasoning", text: block.thinking },
        };
      } else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        yield {
          type: "item.completed",
          item: { id: event.uuid ?? event.message?.id ?? "claude-message", type: "agent_message", text: block.text },
        };
      } else if (block.type === "tool_use") {
        pendingToolUses.set(block.id, {
          name: block.name,
          input: block.input,
          startedAt: event.timestamp,
        });
        if (block.name === "Bash" && typeof block.input?.command === "string") {
          // Mirror Codex's item.started so the viz can show a running command
          // card until the matching tool_result completes it.
          yield {
            type: "item.started",
            item: { id: block.id, type: "command_execution", command: block.input.command, status: "in_progress" },
          };
        } else if (block.name === "Agent") {
          yield {
            type: "item.started",
            item: claudeSubagentStartItem(block),
          };
        }
      }
    }
    return;
  }

  if (event.type === "user") {
    const content = event.message?.content;
    const blocks = Array.isArray(content)
      ? content
      : typeof content === "string" && content.trim()
        ? [{ type: "text", text: content }]
        : [];
    for (const block of blocks) {
      if (block.type === "tool_result") {
        const pending = pendingToolUses.get(block.tool_use_id);
        if (pending) {
          const output = claudeToolResultText(block, event.tool_use_result);
          if (pending.name === "SendMessage") {
            const resumed = claudeResumedSubagentStartItem(
              block.tool_use_id,
              pending,
              event.tool_use_result,
              output,
            );
            if (resumed) {
              pendingToolUses.set(block.tool_use_id, {
                name: "Agent",
                input: {
                  description: resumed.description,
                  subagent_type: resumed.subagent_type,
                  prompt: resumed.prompt,
                },
                startedAt: pending.startedAt,
              });
              yield { type: "item.started", item: resumed };
              continue;
            }
          }
          if (pending.name === "Agent" && isClaudeAsyncSubagentLaunch(output)) {
            yield {
              type: "item.updated",
              item: {
                ...claudeSubagentStartItem({ id: block.tool_use_id, input: pending.input }),
                launch_result: output,
              },
            };
            continue;
          }
          pendingToolUses.delete(block.tool_use_id);
          yield {
            type: "item.completed",
            item: pending.name === "Agent"
              ? claudeSubagentResultItem(block.tool_use_id, pending, output, {
                  completedAt: event.timestamp,
                  failed: block.is_error === true,
                })
              : buildClaudeToolItem(block.tool_use_id, pending, block, event.tool_use_result),
          };
        }
      } else if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        // Goal-mode stop-hook feedback and other injected user text.
        yield {
          type: "item.completed",
          item: { id: event.uuid ?? "claude-feedback", type: "reasoning", text: block.text },
        };
      }
    }
    return;
  }

  if (event.type === "result") {
    const stopReason = event.stop_reason ?? shared.lastAssistantStopReason ?? null;
    if (event.is_error || event.subtype !== "success" || stopReason === "refusal") {
      const errorList = Array.isArray(event.errors)
        ? event.errors.map((entry) => (typeof entry === "string" ? entry : entry?.message ?? "")).filter(Boolean).join("; ")
        : "";
      const message =
        (typeof event.result === "string" && event.result.trim()) ||
        errorList ||
        (stopReason === "refusal"
          ? "Claude stopped with refusal"
          : `Claude turn ended with ${event.subtype ?? "an error"}`);
      yield {
        type: "turn.failed",
        error: {
          message,
          ...(stopReason ? { stopReason } : {}),
        },
      };
      return;
    }
    if (CONFIG.loopGoalsEnabled && shared.latestGoalStatus?.status === "incomplete") {
      yield {
        type: "turn.failed",
        error: {
          message:
            "Claude task ended while loop goal status was incomplete; " +
            "leaving the Ralph turn incomplete so it can be restarted.",
        },
      };
      return;
    }
    yield {
      type: "turn.completed",
      thread_id: event.session_id,
      usage: claudeUsageToCodexShape(event.usage, event.total_cost_usd),
    };
  }
  // system/init, rate_limit_event, thinking_tokens, etc. carry no turn content.
}

function buildClaudeToolItem(toolUseId, pending, resultBlock, toolUseResult) {
  const name = pending.name ?? "tool";
  const input = isPlainObject(pending.input) ? pending.input : {};
  const failed = resultBlock.is_error === true;
  const status = failed ? "failed" : "completed";
  const output = claudeToolResultText(resultBlock, toolUseResult);

  if (name === "Bash") {
    const exitCode = [toolUseResult?.exitCode, toolUseResult?.code, toolUseResult?.exit_code]
      .find((value) => Number.isFinite(value));
    return {
      id: toolUseId,
      type: "command_execution",
      command: typeof input.command === "string" ? input.command : "",
      status,
      ...(Number.isFinite(exitCode) ? { exit_code: exitCode } : failed ? { exit_code: 1 } : { exit_code: 0 }),
      aggregated_output: output,
    };
  }

  if (name === "Edit" || name === "Write" || name === "MultiEdit" || name === "NotebookEdit") {
    const filePath = input.file_path ?? input.notebook_path ?? toolUseResult?.filePath ?? "";
    const kind = toolUseResult?.type === "create"
      ? "add"
      : toolUseResult?.type === "update"
        ? "update"
        : name === "Write"
          ? "add"
          : "update";
    const diff = buildClaudeFileChangeDiff(name, input, toolUseResult);
    return {
      id: toolUseId,
      type: "file_change",
      status,
      changes: [{ kind, path: String(filePath), ...(diff ? { diff } : {}) }],
    };
  }

  if (name === "TodoWrite") {
    const todos = Array.isArray(input.todos) ? input.todos : [];
    return {
      id: toolUseId,
      type: "todo_list",
      items: todos.map((todo) => ({
        text: String(todo?.content ?? todo?.subject ?? ""),
        completed: todo?.status === "completed",
      })),
    };
  }

  if (name === "WebSearch") {
    return { id: toolUseId, type: "web_search", query: String(input.query ?? "") };
  }

  const mcpParts = name.startsWith("mcp__") ? name.split("__") : null;
  const isMcp = Array.isArray(mcpParts) && mcpParts.length >= 3;
  return {
    id: toolUseId,
    type: "mcp_tool_call",
    server: isMcp ? mcpParts[1] : "claude-code",
    tool: isMcp ? mcpParts.slice(2).join("__") : name,
    status,
    input,
    result: output,
    ...(failed ? { error: { message: output || `${name} failed` } } : {}),
  };
}

function buildClaudeFileChangeDiff(name, input, toolUseResult) {
  const limit = CONFIG?.outputTailChars ?? 20000;
  let diff = "";

  const hunks = Array.isArray(toolUseResult?.structuredPatch) ? toolUseResult.structuredPatch : [];
  if (hunks.length > 0) {
    diff = hunks
      .map((hunk) => {
        const header = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;
        const lines = Array.isArray(hunk.lines) ? hunk.lines : [];
        return [header, ...lines].join("\n");
      })
      .join("\n");
  } else if (typeof toolUseResult?.content === "string" && toolUseResult.content) {
    // New file: render the full content as added lines.
    diff = toolUseResult.content
      .split(/\r?\n/)
      .map((line) => `+${line}`)
      .join("\n");
  } else if (name === "Write" && typeof input.content === "string" && input.content) {
    diff = input.content
      .split(/\r?\n/)
      .map((line) => `+${line}`)
      .join("\n");
  } else if (typeof input.old_string === "string" || typeof input.new_string === "string") {
    const removed = String(input.old_string ?? "")
      .split(/\r?\n/)
      .map((line) => `-${line}`);
    const added = String(input.new_string ?? "")
      .split(/\r?\n/)
      .map((line) => `+${line}`);
    diff = [...removed, ...added].join("\n");
  }

  if (!diff) {
    return null;
  }
  return diff.length > limit ? `${diff.slice(0, limit)}\n[diff truncated by Ralph]` : diff;
}

function claudeToolResultText(resultBlock, toolUseResult) {
  const limit = CONFIG?.outputTailChars ?? 20000;
  let text = "";
  if (toolUseResult && (typeof toolUseResult.stdout === "string" || typeof toolUseResult.stderr === "string")) {
    text = combineOutput(toolUseResult.stdout ?? "", toolUseResult.stderr ?? "");
  } else if (typeof resultBlock.content === "string") {
    text = resultBlock.content;
  } else if (Array.isArray(resultBlock.content)) {
    text = resultBlock.content
      .map((part) => (part?.type === "text" ? part.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  text = text.trim();
  return text.length > limit ? text.slice(text.length - limit) : text;
}

function emptyCodexUsage() {
  return {
    input_tokens: 0,
    cached_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
  };
}

function addCodexUsage(a, b) {
  return {
    input_tokens: (a?.input_tokens ?? 0) + (b?.input_tokens ?? 0),
    cached_input_tokens: (a?.cached_input_tokens ?? 0) + (b?.cached_input_tokens ?? 0),
    output_tokens: (a?.output_tokens ?? 0) + (b?.output_tokens ?? 0),
    reasoning_output_tokens: (a?.reasoning_output_tokens ?? 0) + (b?.reasoning_output_tokens ?? 0),
    total_tokens: (a?.total_tokens ?? 0) + (b?.total_tokens ?? 0),
  };
}

function claudeUsageToCodexShape(usage, totalCostUsd) {
  const input = usage?.input_tokens ?? 0;
  const cacheRead = usage?.cache_read_input_tokens ?? 0;
  const cacheCreation = usage?.cache_creation_input_tokens ?? 0;
  const output = usage?.output_tokens ?? 0;
  return {
    input_tokens: input + cacheRead + cacheCreation,
    cached_input_tokens: cacheRead,
    output_tokens: output,
    reasoning_output_tokens: usage?.output_tokens_details?.thinking_tokens ?? 0,
    total_tokens: input + cacheRead + cacheCreation + output,
    ...(Number.isFinite(totalCostUsd) ? { total_cost_usd: totalCostUsd } : {}),
  };
}

class ClaudeExec {
  constructor(options = {}) {
    this.claudePath = options.claudePath || "claude";
  }

  buildCommonArgs(args) {
    const commandArgs = ["--print", "--dangerously-skip-permissions"];
    if (args.model) {
      commandArgs.push("--model", args.model);
    }
    if (args.threadId) {
      commandArgs.push("--resume", args.threadId);
    }
    if (args.additionalDirectories?.length) {
      commandArgs.push("--add-dir", ...args.additionalDirectories);
    }
    return commandArgs;
  }

  async clearGoal(args, options = {}) {
    const commandArgs = [...this.buildCommonArgs(args), "--output-format", "json"];
    try {
      const stdout = await this.runToCompletion(commandArgs, "/goal clear", args);
      const result = JSON.parse(stdout);
      if (result?.is_error) {
        throw new Error(String(result.result || "Claude reported an error while clearing the goal"));
      }
      return true;
    } catch (error) {
      if (options.required) {
        throw error;
      }
      log(`Failed to clear Claude loop goal: ${formatErrorMessage(error)}`);
      return false;
    }
  }

  async compact(args) {
    let compactBoundary = null;
    let result = null;
    const lines = this.run({
      ...args,
      input: "/compact",
      appendSystemPrompt: null,
    });
    for await (const line of lines) {
      let event;
      try {
        event = JSON.parse(line);
      } catch (error) {
        throw new Error(`Failed to parse Claude compact JSON event: ${line}`, { cause: error });
      }
      if (event.type === "system" && event.subtype === "compact_boundary") {
        compactBoundary = event;
      }
      if (event.type === "result") {
        result = event;
      }
    }

    if (!result) {
      throw new Error("Claude compact command ended without a result event");
    }
    const resultText = typeof result.result === "string" ? result.result.trim() : "";
    if (
      result.is_error ||
      result.subtype !== "success" ||
      /(?:error during compaction|compaction failed)/i.test(resultText)
    ) {
      throw new Error(resultText || "Claude reported an error during compaction");
    }
    if (!compactBoundary) {
      throw new Error(
        `Claude compact command completed without a compact_boundary event` +
          `${resultText ? `: ${resultText}` : ""}`,
      );
    }
    return {
      compactMetadata: compactBoundary.compact_metadata ?? compactBoundary.compactMetadata ?? null,
      usage: result?.usage ?? null,
      totalCostUsd: Number.isFinite(result?.total_cost_usd) ? result.total_cost_usd : null,
    };
  }

  async runToCompletion(commandArgs, input, args) {
    const child = spawnTracked(this.claudePath, commandArgs, {
      cwd: args.workingDirectory || process.cwd(),
      isolateSession: true,
      isolationProvider: "claude",
      limitResources: true,
      isolationWritableDirs: [
        args.workingDirectory,
        ...(args.additionalDirectories ?? []),
      ],
      signal: args.signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdoutChunks = [];
    child.stdout?.on("data", (chunk) => {
      stdoutChunks.push(chunk);
    });
    const stderrChunks = [];
    child.stderr?.on("data", (chunk) => {
      stderrChunks.push(chunk);
    });
    const exit = new Promise((resolve) => {
      child.once("error", (error) => resolve({ error }));
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    child.stdin?.write(input ?? "");
    child.stdin?.end();
    try {
      const result = await exit;
      if (result.error) {
        throw result.error;
      }
      if (result.code === 0 && !result.signal) {
        return Buffer.concat(stdoutChunks).toString("utf8");
      }
      const detail = result.signal ? `signal ${result.signal}` : `code ${result.code ?? 1}`;
      throw new Error(`Claude exited with ${detail}: ${Buffer.concat(stderrChunks).toString("utf8")}`);
    } finally {
      terminateChildProcess(child);
      await cleanupChildResourceScope(child);
    }
  }

  async *run(args) {
    const commandArgs = [
      ...this.buildCommonArgs(args),
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
    ];
    let appendSystemPromptTempPath = null;
    const appendSystemPromptViaFd = Boolean(args.appendSystemPrompt) && process.platform !== "win32";
    if (args.modelReasoningEffort) {
      commandArgs.push("--effort", args.modelReasoningEffort);
    }
    if (args.appendSystemPrompt) {
      if (appendSystemPromptViaFd) {
        commandArgs.push(
          "--append-system-prompt-file",
          sessionIsolationEnabled()
            ? CLAUDE_SYSTEM_PROMPT_ISOLATED_PATH
            : CLAUDE_SYSTEM_PROMPT_FD_PATH,
        );
      } else {
        appendSystemPromptTempPath = path.join(
          os.tmpdir(),
          `ralph-claude-system-prompt-${randomUUID()}.txt`,
        );
        await fs.writeFile(appendSystemPromptTempPath, args.appendSystemPrompt, { mode: 0o600 });
        commandArgs.push("--append-system-prompt-file", appendSystemPromptTempPath);
      }
    }
    // Fallback alarms keep print mode alive after its final response, blocking
    // Ralph's external checks. Ralph owns retry and turn scheduling.
    const disallowedTools = ["ScheduleWakeup"];
    if (args.webSearchEnabled === false) disallowedTools.push("WebSearch");
    commandArgs.push("--disallowed-tools", disallowedTools.join(","));

    const child = spawnTracked(this.claudePath, commandArgs, {
      cwd: args.workingDirectory || process.cwd(),
      isolateSession: true,
      isolationProvider: "claude",
      limitResources: true,
      isolationWritableDirs: [
        args.workingDirectory,
        ...(args.additionalDirectories ?? []),
      ],
      isolationFdFiles: appendSystemPromptViaFd && sessionIsolationEnabled()
        ? [{
            fd: CLAUDE_SYSTEM_PROMPT_FD,
            destination: CLAUDE_SYSTEM_PROMPT_ISOLATED_PATH,
          }]
        : [],
      signal: args.signal,
      stdio: appendSystemPromptViaFd
        ? ["pipe", "pipe", "pipe", "pipe"]
        : ["pipe", "pipe", "pipe"],
    });
    let spawnError = null;
    child.once("error", (error) => {
      spawnError = error;
    });
    if (!child.stdin || !child.stdout) {
      terminateChildProcess(child);
      await cleanupChildResourceScope(child);
      if (appendSystemPromptTempPath) {
        await fs.unlink(appendSystemPromptTempPath).catch(() => {});
      }
      throw new Error("Claude exec did not expose stdio pipes");
    }

    if (appendSystemPromptViaFd) {
      const systemPromptInput = child.stdio[CLAUDE_SYSTEM_PROMPT_FD];
      if (!systemPromptInput?.writable) {
        terminateChildProcess(child);
        await cleanupChildResourceScope(child);
        throw new Error("Claude exec did not expose the system-prompt pipe");
      }
      // Claude opens /dev/fd/3 as --append-system-prompt-file while stdin
      // remains available for the /goal command or continuation message.
      systemPromptInput.on("error", () => {});
      systemPromptInput.end(args.appendSystemPrompt);
    }

    const stderrChunks = [];
    child.stderr?.on("data", (chunk) => {
      stderrChunks.push(chunk);
      if (stderrChunks.length > 40) {
        stderrChunks.splice(0, stderrChunks.length - 40);
      }
    });

    const exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        resolve({ code, signal });
      });
    });
    const rl = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    });

    child.stdin.write(args.input ?? "");
    child.stdin.end();

    const watchdog = createClaudeResponseWatchdog({
      rootPid: child.pid,
      graceMs: Number(process.env.RALPH_CLAUDE_RESPONSE_GRACE_MS ?? 60_000),
      onStatus: (status) => {
        if (status.status === "waiting") log("Claude response finished; waiting on background tasks (process still open).");
        else if (status.status === "self-wait-stopped") log(`Stopped verified self-matching Claude polling shell ${status.pid}; waiting for goal completion and validation.`);
        else log(`Claude background-task inspection failed: ${status.message}`);
      },
    });
    child.once("exit", () => watchdog.close());
    try {
      for await (const line of rl) {
        if (line.trim()) {
          try { watchdog.observe(JSON.parse(line)); } catch { /* Existing parser reports malformed events. */ }
          yield line;
        }
      }
      if (spawnError) {
        throw spawnError;
      }
      const { code, signal } = await exitPromise;
      if (code !== 0 || signal) {
        const detail = signal ? `signal ${signal}` : `code ${code ?? 1}`;
        throw agentExitError(`Claude exec exited with ${detail}: ${Buffer.concat(stderrChunks).toString("utf8")}`, signal, code);
      }
    } finally {
      watchdog.close();
      rl.close();
      terminateChildProcess(child);
      await cleanupChildResourceScope(child);
      if (appendSystemPromptTempPath) {
        await fs.unlink(appendSystemPromptTempPath).catch(() => {});
      }
    }
  }
}

class Antigravity {
  constructor(options = {}) {
    this.options = options;
    this.exec = new AntigravityExec(options);
  }

  startThread(options = {}) {
    return new AntigravityThread(this.exec, this.options, options);
  }

  resumeThread(id, options = {}) {
    return new AntigravityThread(this.exec, this.options, options, id);
  }
}

class AntigravityThread {
  constructor(exec, antigravityOptions, threadOptions, id = null) {
    this.exec = exec;
    this.antigravityOptions = antigravityOptions;
    this.threadOptions = threadOptions;
    this._id = id;
  }

  get id() {
    return this._id;
  }

  async runStreamed(input, turnOptions = {}) {
    return { events: this.runStreamedInternal(input, turnOptions) };
  }

  async *runStreamedInternal(input, turnOptions = {}) {
    const { prompt } = normalizeCodexInput(input);
    const events = this.exec.run({
      input: prompt,
      threadId: this._id,
      model: this.threadOptions.model,
      workingDirectory: this.threadOptions.workingDirectory,
      additionalDirectories: this.threadOptions.additionalDirectories,
      signal: turnOptions.signal,
    });

    for await (const line of events) {
      let event;
      try {
        event = JSON.parse(line);
      } catch (error) {
        throw new Error(`Failed to parse Antigravity JSON event: ${line}`, { cause: error });
      }
      if (event.type === "thread.started") {
        this._id = event.thread_id;
      }
      yield event;
    }
  }
}

class AntigravityExec {
  constructor(options = {}) {
    this.pythonPath = options.pythonPath || "python3";
    this.scriptPath = options.scriptPath || path.join(RALPH_DIR, "scripts", "antigravity-turn.py");
    this.options = options;
  }

  async *run(args) {
    const workspaces = [
      args.workingDirectory,
      ...(args.additionalDirectories ?? []),
    ].filter(Boolean);
    const config = {
      provider: "antigravity",
      conversationId: args.threadId,
      model: args.model,
      workdir: args.workingDirectory,
      workspaces,
      stateDir: CONFIG.stateDir,
      runName: CONFIG.runName,
      goalPath: getPortableGoalPath(),
      goalProgressPath: path.join(PRIVATE_WRITE_LAYOUT?.root ?? CONFIG.stateDir, "goal-progress.jsonl"),
      saveDir: this.options.saveDir,
      appDataDir: this.options.appDataDir,
      skillsPaths: this.options.skillsPaths ?? [],
      allowAll: this.options.allowAll !== false,
      structuredFinish: this.options.structuredFinish !== false,
      sdkPath: this.options.sdkPath,
      harnessPath: this.options.harnessPath,
      mockResponse: this.options.mockResponse,
      requestDelayMs: this.options.requestDelayMs,
    };

    const env = buildAntigravityExecEnv(this.options, config);
    const child = spawnTracked(this.pythonPath, [this.scriptPath], {
      cwd: args.workingDirectory || process.cwd(),
      env,
      isolateSession: true,
      limitResources: true,
      isolationWritableDirs: [
        args.workingDirectory,
        ...(args.additionalDirectories ?? []),
        this.options.saveDir,
        this.options.appDataDir,
      ],
      signal: args.signal,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let spawnError = null;
    child.once("error", (error) => {
      spawnError = error;
    });
    if (!child.stdin || !child.stdout) {
      terminateChildProcess(child);
      await cleanupChildResourceScope(child);
      throw new Error("Antigravity bridge did not expose stdio pipes");
    }

    const stderrChunks = [];
    child.stderr?.on("data", (chunk) => {
      stderrChunks.push(chunk);
      if (stderrChunks.length > 40) {
        stderrChunks.splice(0, stderrChunks.length - 40);
      }
    });

    const exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => {
        resolve({ code, signal });
      });
    });
    const rl = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    });

    child.stdin.write(args.input ?? "");
    child.stdin.end();

    try {
      for await (const line of rl) {
        if (line.trim()) {
          yield line;
        }
      }
      if (spawnError) {
        throw spawnError;
      }
      const { code, signal } = await exitPromise;
      if (code !== 0 || signal) {
        const detail = signal ? `signal ${signal}` : `code ${code ?? 1}`;
        throw agentExitError(`Antigravity bridge exited with ${detail}: ${Buffer.concat(stderrChunks).toString("utf8")}`, signal, code);
      }
    } finally {
      rl.close();
      terminateChildProcess(child);
      await cleanupChildResourceScope(child);
    }
  }
}

function buildAntigravityExecEnv(options, config) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  env.RALPH_ANTIGRAVITY_CONFIG_JSON = JSON.stringify(config);
  if (options.sdkPath) {
    env.PYTHONPATH = env.PYTHONPATH ? `${options.sdkPath}:${env.PYTHONPATH}` : options.sdkPath;
  }
  if (options.harnessPath) {
    env.ANTIGRAVITY_HARNESS_PATH = options.harnessPath;
  }
  return env;
}

function watchCodexSessionTaskComplete(threadId, startedAtMs, onComplete, options = {}) {
  let stopped = false;
  let polling = false;

  const poll = async () => {
    if (stopped || polling) {
      return;
    }
    polling = true;
    try {
      const result = await getCodexSessionTaskCompletion(threadId, startedAtMs, options);
      if (!stopped && result.status !== "pending") {
        stopped = true;
        clearInterval(timer);
        onComplete(result);
      }
    } catch (_) {
      // Session files are best-effort; stdout remains the primary stream.
    } finally {
      polling = false;
    }
  };

  const timer = setInterval(poll, 1000);
  timer.unref?.();
  poll();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

async function getCodexSessionTaskCompletion(threadId, startedAtMs, options = {}) {
  const files = await findCodexSessionFiles(threadId);
  const records = [];
  for (const filePath of files) {
    const raw = await readRecentText(filePath, CODEX_SESSION_WATCH_TAIL_BYTES);
    const lines = raw.split(/\r?\n/);
    if (raw.length >= CODEX_SESSION_WATCH_TAIL_BYTES) {
      lines.shift();
    }
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        continue;
      }
      let record;
      try {
        record = JSON.parse(trimmed);
      } catch (_) {
        continue;
      }
      if (record?.type === "event_msg" || record?.type === "response_item") records.push(record);
    }
  }

  return codexSessionTaskCompletion(records, {
    ...options, threadId, startedAtMs,
    settleMs: CODEX_TASK_COMPLETE_SETTLE_MS,
    continuationGraceMs: CODEX_GOAL_CONTINUATION_GRACE_MS,
  });
}

async function readRecentText(filePath, maxBytes) {
	const handle = await fs.open(filePath, "r");
	try {
		const stat = await handle.stat();
		const length = Math.min(stat.size, maxBytes);
		const buffer = Buffer.alloc(length);
		await handle.read(buffer, 0, length, stat.size - length);
		return buffer.toString("utf8");
	} finally {
		await handle.close();
	}
}

async function findCodexSessionFiles(threadId) {
  const sessionsDir = path.join(CODEX_DIR, "sessions");
  const matches = [];
  await walkCodexSessionFiles(sessionsDir, matches, threadId, 0);
  return matches.sort();
}

async function walkCodexSessionFiles(directory, matches, threadId, depth) {
  if (depth > 5) {
    return;
  }
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      return;
    }
    throw error;
  }
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await walkCodexSessionFiles(entryPath, matches, threadId, depth + 1);
    } else if (entry.isFile() && entry.name.endsWith(`${threadId}.jsonl`)) {
      matches.push(entryPath);
    }
  }
}

function normalizeCodexInput(input) {
  if (typeof input === "string") {
    return { prompt: input, images: [] };
  }

  const promptParts = [];
  const images = [];
  for (const item of input ?? []) {
    if (item?.type === "text") {
      promptParts.push(item.text ?? "");
    } else if (item?.type === "local_image") {
      images.push(item.path);
    }
  }
  return { prompt: promptParts.join("\n\n"), images };
}

const CODEX_TOOL_RESULT_METADATA_MARKER = "<ralph_codex_tool_result_metadata>";

function attachCodexToolResultMetadataPrompt(prompt) {
  const text = String(prompt ?? "");
  if (text.includes(CODEX_TOOL_RESULT_METADATA_MARKER)) {
    return text;
  }
  return `${text}\n\n${CODEX_TOOL_RESULT_METADATA_MARKER}\n` +
    "When calling tools.exec_command or tools.write_stdin from JavaScript code mode, " +
    "emit each complete result object (for example, text(JSON.stringify(result))) instead " +
    "of emitting only result.output. For batches, preserve exit_code and session_id for " +
    "every result so Ralph can reconstruct long-running commands.\n" +
    `</ralph_codex_tool_result_metadata>`;
}

function buildCodexExecEnv(envOverride, apiKey) {
  const env = {};
  if (envOverride) {
    Object.assign(env, envOverride);
  } else {
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) {
        env[key] = value;
      }
    }
  }
  if (!env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE) {
    env.CODEX_INTERNAL_ORIGINATOR_OVERRIDE = "ralph";
  }
  if (apiKey) {
    env.CODEX_API_KEY = apiKey;
  }
  return env;
}

function appendSerializedConfigOverrides(args, configOverrides) {
  for (const override of serializeConfigOverrides(configOverrides)) {
    args.push("--config", override);
  }
}

function serializeConfigOverrides(configOverrides) {
  const overrides = [];
  flattenConfigOverrides(configOverrides, "", overrides);
  return overrides;
}

function flattenConfigOverrides(value, prefix, overrides) {
  if (!isPlainObject(value)) {
    if (!prefix) {
      return;
    }
    overrides.push(`${prefix}=${toTomlValue(value, prefix)}`);
    return;
  }

  for (const [key, child] of Object.entries(value)) {
    if (child === undefined) {
      continue;
    }
    const pathKey = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(child)) {
      flattenConfigOverrides(child, pathKey, overrides);
    } else {
      overrides.push(`${pathKey}=${toTomlValue(child, pathKey)}`);
    }
  }
}

function toTomlValue(value, valuePath) {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item, index) => toTomlValue(item, `${valuePath}[${index}]`)).join(", ")}]`;
  }
  if (isPlainObject(value)) {
    return `{${Object.entries(value)
      .filter(([, child]) => child !== undefined)
      .map(([key, child]) => `${formatTomlKey(key)} = ${toTomlValue(child, `${valuePath}.${key}`)}`)
      .join(", ")}}`;
  }
  throw new Error(`Unsupported Codex config override value at ${valuePath}`);
}

function formatTomlKey(key) {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function withCodexAppServer(callback) {
  const client = new CodexAppServerClient({
    codexPath: CONFIG.codexPath,
  });
  try {
    await client.initialize();
    return await callback(client);
  } finally {
    await client.close();
  }
}

async function collectStreamedTurn(events, options = {}) {
  const items = [];
  let finalResponse = "";
  let usage = null;
  let turnFailure = null;
  let pendingReconnect = null;
  const prompt = typeof options.prompt === "string" ? options.prompt : "";
  let threadId = options.threadId ?? null;
  const turnNumber = options.turnNumber ?? null;
  const provider = options.provider ?? CONFIG.provider;
  let eventLogPath = buildEventLogPath(threadId);
  const pendingEventRecords = Array.isArray(options.preTurnEventRecords)
    ? options.preTurnEventRecords.filter(Boolean)
      .map(clonePendingEventRecord)
    : [];

  const promptEventRecord = buildRalphPromptEventRecord({
    prompt,
    threadId,
    turnNumber,
  });
  if (promptEventRecord) {
    pendingEventRecords.push(promptEventRecord);
  }

  for await (const event of events) {
    threadId = threadId ?? getEventThreadId(event);
    eventLogPath = eventLogPath ?? buildEventLogPath(threadId);
    applyThreadIdToPendingRecords(pendingEventRecords, threadId);
    const eventRecord = {
      recordedAt: new Date().toISOString(),
      threadId,
      turnNumber,
      eventType: event.type,
      event,
    };
    if (eventLogPath) {
      await flushEventLogBuffer(eventLogPath, pendingEventRecords);
      await appendJsonLine(eventLogPath, eventRecord);
    } else {
      pendingEventRecords.push(eventRecord);
    }

    log(`${formatProviderLabel(provider)} event: ${summarizeEvent(event)}`);
    if (event.type === "item.completed") {
      items.push(event.item);
      if (event.item.type === "agent_message") {
        finalResponse = event.item.text;
      }
    } else if (event.type === "turn.completed") {
      usage = event.usage;
      pendingReconnect = null;
    } else if (event.type === "codex.task_complete") {
      pendingReconnect = null;
    } else if (event.type === "turn.failed") {
      turnFailure = event.error;
      break;
    } else if (event.type === "error") {
      if (provider === "codex" && TURN_LIFECYCLE.isCodexReconnectNotice(event) && !isSafetyStop(event)) {
        pendingReconnect = event.message;
        continue;
      }
      turnFailure = event;
      break;
    }
  }

  if (turnFailure) {
    throw buildStreamedTurnError(turnFailure.message, {
      threadId,
      turnNumber,
      codexErrorInfo: turnFailure.codexErrorInfo ?? turnFailure.codex_error_info,
      code: turnFailure.code ?? turnFailure.reason,
      stopReason: turnFailure.stopReason ?? turnFailure.stop_reason ?? turnFailure.finishReason ?? turnFailure.finish_reason,
      additionalDetails: turnFailure.additionalDetails ?? turnFailure.additional_details,
      exitCode: turnFailure.exitCode,
      killedBySignal: turnFailure.killedBySignal,
    });
  }
  if (pendingReconnect) {
    throw buildStreamedTurnError(`Codex stream disconnected before completion: ${pendingReconnect}`, { threadId, turnNumber });
  }

  await flushEventLogBuffer(eventLogPath, pendingEventRecords);

  return { items, finalResponse, usage, threadId };
}

function buildStreamedTurnError(message, {
  threadId = null, turnNumber = null, codexErrorInfo, code, stopReason, additionalDetails, exitCode, killedBySignal,
} = {}) {
  const error = new Error(message);
  error.threadId = threadId;
  error.turnNumber = turnNumber;
  if (codexErrorInfo != null) error.codexErrorInfo = codexErrorInfo;
  if (code != null) error.code = code;
  if (stopReason != null) error.stopReason = stopReason;
  if (additionalDetails != null) error.additionalDetails = additionalDetails;
  if (exitCode != null) error.exitCode = exitCode;
  if (killedBySignal != null) error.killedBySignal = killedBySignal;
  return error;
}

function clonePendingEventRecord(record) {
  return { ...record };
}

function combineOutput(stdout, stderr) {
  if (stdout && stderr) {
    return `${stdout}\n${stderr}`.trim();
  }
  return (stdout || stderr).trim();
}

async function loadConfig() {
  const fileConfig = await loadConfigFile();
  const codexHome = resolveOptionalPath(
    process.env.RALPH_CODEX_HOME ?? fileConfig.codexHome ?? DEFAULT_CONFIG.codexHome,
  );
  if (codexHome) {
    if (!existsSync(codexHome)) {
      throw new Error(`Config codexHome does not exist: ${codexHome}`);
    }
    // Pin the provider state directory for this run instead of relying on the
    // ambient shell (an alias or exported CODEX_HOME). Child Codex processes
    // inherit it through process.env; Ralph's own session tailing uses CODEX_DIR.
    CODEX_DIR = codexHome;
    process.env.CODEX_HOME = codexHome;
  }
  const provider = normalizeProvider(process.env.RALPH_PROVIDER ?? fileConfig.provider ?? DEFAULT_CONFIG.provider);
  const model =
    process.env.RALPH_MODEL ??
    fileConfig.model ??
    defaultModelForProvider(provider);
  const reasoningEffort =
    (provider === "agy" ? agyModelEffort(model) : null) ??
    process.env.RALPH_REASONING_EFFORT ??
    fileConfig.reasoningEffort ??
    DEFAULT_CONFIG.reasoningEffort;
  const name =
    process.env.RALPH_NAME ??
    fileConfig.name ??
    deriveLegacyName(fileConfig.workdir) ??
    DEFAULT_CONFIG.name;
  const runName = buildRunName({ name, model, reasoningEffort });
  const explicitWorkdir = process.env.RALPH_WORKDIR ?? fileConfig.workdir;
  const explicitStateDir = process.env.RALPH_STATE_DIR;
  const baseDir = path.resolve(
    process.cwd(),
    process.env.RALPH_BASE_DIR ??
      fileConfig.baseDir ??
      deriveLegacyBaseDir(fileConfig.workdir) ??
      DEFAULT_CONFIG.baseDir,
  );
  const stateBaseDir = path.resolve(
    process.cwd(),
    process.env.RALPH_STATE_BASE_DIR ??
      fileConfig.stateBaseDir ??
      deriveLegacyStateBaseDir(fileConfig.stateDir) ??
      DEFAULT_CONFIG.stateBaseDir,
  );
  const stateDir = explicitStateDir
    ? path.resolve(process.cwd(), explicitStateDir)
    : path.join(stateBaseDir, runName);
  const unrealStateDir = resolveOptionalPath(
    process.env.RALPH_UNREAL_STATE_DIR ?? fileConfig.unrealStateDir ??
      path.join(stateBaseDir, "unreal-provider", runName),
  );
  const strandsStateDir = resolveOptionalPath(
    process.env.RALPH_STRANDS_STATE_DIR ?? fileConfig.strandsStateDir ??
      path.join(stateBaseDir, "strands-provider", runName),
  );

  const configuredTestCommand =
    process.env.RALPH_TEST_COMMAND ?? fileConfig.testCommand ?? DEFAULT_CONFIG.testCommand;
  const checks = normalizeCheckConfig(fileConfig.checks, configuredTestCommand);
  const phases = normalizePhaseConfig(fileConfig.phases, checks);
  const primaryCheck = checks.find((check) => check.primary) ?? checks[0];
  const driverMode = normalizeDriverMode(
    process.env.RALPH_DRIVER_MODE ?? fileConfig.driverMode ?? DEFAULT_CONFIG.driverMode,
  );
  const antigravityScriptPath = path.resolve(
    process.cwd(),
    process.env.RALPH_ANTIGRAVITY_SCRIPT_PATH ??
      fileConfig.antigravityScriptPath ??
      DEFAULT_CONFIG.antigravityScriptPath,
  );
  const resourceLimits = normalizeResourceLimits(fileConfig.resourceLimits);
  if (process.env.RALPH_RESOURCE_LIMITS != null) {
    resourceLimits.enabled = parseBoolean(
      process.env.RALPH_RESOURCE_LIMITS,
      resourceLimits.enabled,
    );
  }
  if (process.env.RALPH_RESOURCE_LIMITS_MEMORY_MAX != null) {
    resourceLimits.memoryMax = String(process.env.RALPH_RESOURCE_LIMITS_MEMORY_MAX);
  }
  if (process.env.RALPH_RESOURCE_LIMITS_CLEANUP_TIMEOUT_SEC != null) {
    resourceLimits.cleanupTimeoutSec = parsePositiveNumber(
      process.env.RALPH_RESOURCE_LIMITS_CLEANUP_TIMEOUT_SEC,
      resourceLimits.cleanupTimeoutSec,
    );
  }
  const sessionIsolation = normalizeSessionIsolation(fileConfig.sessionIsolation);
  if (process.env.RALPH_SESSION_ISOLATION != null) {
    sessionIsolation.enabled = parseBoolean(
      process.env.RALPH_SESSION_ISOLATION,
      sessionIsolation.enabled,
    );
  }
  if (process.env.RALPH_SESSION_ISOLATION_BACKEND != null) {
    sessionIsolation.backend = normalizeSessionIsolationBackend(
      process.env.RALPH_SESSION_ISOLATION_BACKEND,
    );
  }
  if (process.env.RALPH_SESSION_ISOLATION_READ_ONLY_ROOT != null) {
    sessionIsolation.readOnlyRoot = parseBoolean(
      process.env.RALPH_SESSION_ISOLATION_READ_ONLY_ROOT,
      sessionIsolation.readOnlyRoot,
    );
  }
  if (process.env.RALPH_SESSION_ISOLATION_PRIVATE_TMP != null) {
    sessionIsolation.privateTmp = parseBoolean(
      process.env.RALPH_SESSION_ISOLATION_PRIVATE_TMP,
      sessionIsolation.privateTmp,
    );
  }
  if (process.env.RALPH_SESSION_ISOLATION_BWRAP_PATH != null) {
    sessionIsolation.bwrapPath = process.env.RALPH_SESSION_ISOLATION_BWRAP_PATH;
  }
  if (process.env.RALPH_SESSION_ISOLATION_PRIVATE_WRITE_DIR != null) {
    sessionIsolation.privateWriteDir = process.env.RALPH_SESSION_ISOLATION_PRIVATE_WRITE_DIR;
  }
  if (process.env.RALPH_SESSION_ISOLATION_PRIVATE_WRITE_MAX_BYTES != null) {
    sessionIsolation.privateWriteMaxBytes = Number(process.env.RALPH_SESSION_ISOLATION_PRIVATE_WRITE_MAX_BYTES);
  }
  const validatedSessionIsolation = normalizePrivateWriteSettings(sessionIsolation);

  return {
    provider,
    driverMode,
    baseDir,
    name,
    runName,
    workdir: explicitWorkdir
      ? path.resolve(process.cwd(), explicitWorkdir)
      : path.join(baseDir, runName),
    assignmentLayout: fileConfig.assignmentLayout,
    testCommand: primaryCheck?.command ?? configuredTestCommand,
    checks,
    phases,
    testSubsets: normalizeTestSubsets(fileConfig.testSubsets),
    extraStages: normalizeStageList(
      process.env.RALPH_EXTRA_STAGES ?? fileConfig.extraStages ?? DEFAULT_CONFIG.extraStages,
      "extraStages",
    ),
    autoTestSubsets: parseBoolean(
      process.env.RALPH_AUTO_TEST_SUBSETS ?? fileConfig.autoTestSubsets,
      DEFAULT_CONFIG.autoTestSubsets,
    ),
    autoTestSubsetThreshold: parseNonNegativeInt(
      process.env.RALPH_AUTO_TEST_SUBSET_THRESHOLD ?? fileConfig.autoTestSubsetThreshold,
      DEFAULT_CONFIG.autoTestSubsetThreshold,
    ),
    autoTestSubsetMaxFiles: parseNonNegativeInt(
      process.env.RALPH_AUTO_TEST_SUBSET_MAX_FILES ?? fileConfig.autoTestSubsetMaxFiles,
      DEFAULT_CONFIG.autoTestSubsetMaxFiles,
    ),
    autoTestSubsetTargetFiles: parseNonNegativeInt(
      process.env.RALPH_AUTO_TEST_SUBSET_TARGET_FILES ?? fileConfig.autoTestSubsetTargetFiles,
      DEFAULT_CONFIG.autoTestSubsetTargetFiles,
    ),
    initialStage: normalizeStageName(process.env.RALPH_INITIAL_STAGE ?? fileConfig.initialStage),
    initialSubset: normalizeTestSubset(process.env.RALPH_INITIAL_SUBSET ?? fileConfig.initialSubset),
    stopAfterStage: normalizeOptionalStageConfig(
      process.env.RALPH_STOP_AFTER_STAGE ?? fileConfig.stopAfterStage ?? DEFAULT_CONFIG.stopAfterStage,
      "stopAfterStage",
    ),
    maxTurns: parsePositiveInt(
      process.env.RALPH_MAX_TURNS ?? fileConfig.maxTurns,
      DEFAULT_CONFIG.maxTurns,
    ),
    stateBaseDir,
    stateDir,
    model,
    reasoningEffort,
    sandboxMode:
      process.env.RALPH_SANDBOX_MODE ??
      fileConfig.sandboxMode ??
      DEFAULT_CONFIG.sandboxMode,
    approvalPolicy:
      process.env.RALPH_APPROVAL_POLICY ??
      fileConfig.approvalPolicy ??
      DEFAULT_CONFIG.approvalPolicy,
    networkAccessEnabled: parseBoolean(
      process.env.RALPH_NETWORK_ACCESS ?? fileConfig.networkAccessEnabled,
      DEFAULT_CONFIG.networkAccessEnabled,
    ),
    webSearchEnabled: parseBoolean(
      process.env.RALPH_WEB_SEARCH_ENABLED ?? fileConfig.webSearchEnabled,
      DEFAULT_CONFIG.webSearchEnabled,
    ),
    additionalDirectories: parseAdditionalDirectories(
      process.env.RALPH_ADDITIONAL_DIRECTORIES ?? fileConfig.additionalDirectories,
    ),
    outputTailChars: parsePositiveInt(
      process.env.RALPH_OUTPUT_TAIL_CHARS ?? fileConfig.outputTailChars,
      DEFAULT_CONFIG.outputTailChars,
    ),
    codexPath: process.env.RALPH_CODEX_PATH ?? fileConfig.codexPath ?? DEFAULT_CONFIG.codexPath,
    unrealPath: process.env.RALPH_UNREAL_PATH ?? fileConfig.unrealPath ?? DEFAULT_CONFIG.unrealPath,
    unrealStateDir,
    strandsPath: resolveOptionalPath(
      process.env.RALPH_STRANDS_PATH ?? fileConfig.strandsPath ?? DEFAULT_CONFIG.strandsPath,
    ),
    strandsStateDir,
    claudePath: process.env.RALPH_CLAUDE_PATH ?? fileConfig.claudePath ?? DEFAULT_CONFIG.claudePath,
    agyPath: process.env.RALPH_AGY_PATH ?? fileConfig.agyPath ?? DEFAULT_CONFIG.agyPath,
    claudeCompactOnIncompleteGoal: parseBoolean(
      process.env.RALPH_CLAUDE_COMPACT_ON_INCOMPLETE_GOAL ??
        fileConfig.claudeCompactOnIncompleteGoal,
      DEFAULT_CONFIG.claudeCompactOnIncompleteGoal,
    ),
    claudeGoalCompactionWindowMs: parsePositiveInt(
      process.env.RALPH_CLAUDE_GOAL_COMPACTION_WINDOW_MS ?? fileConfig.claudeGoalCompactionWindowMs,
      DEFAULT_CONFIG.claudeGoalCompactionWindowMs,
    ),
    antigravityPython:
      process.env.RALPH_ANTIGRAVITY_PYTHON ??
      fileConfig.antigravityPython ??
      DEFAULT_CONFIG.antigravityPython,
    antigravityScriptPath,
    antigravitySdkPath: resolveOptionalPath(
      process.env.RALPH_ANTIGRAVITY_SDK_PATH ?? fileConfig.antigravitySdkPath ?? DEFAULT_CONFIG.antigravitySdkPath,
    ),
    antigravityHarnessPath: resolveOptionalPath(
      process.env.RALPH_ANTIGRAVITY_HARNESS_PATH ??
        fileConfig.antigravityHarnessPath ??
        DEFAULT_CONFIG.antigravityHarnessPath,
    ),
    antigravitySaveDir: resolveOptionalPath(
      process.env.RALPH_ANTIGRAVITY_SAVE_DIR ??
        fileConfig.antigravitySaveDir ??
        path.join(validatedSessionIsolation.privateWriteDir ?? stateDir, "antigravity-save"),
    ),
    antigravityAppDataDir: resolveOptionalPath(
      process.env.RALPH_ANTIGRAVITY_APP_DATA_DIR ??
        fileConfig.antigravityAppDataDir ??
        path.join(validatedSessionIsolation.privateWriteDir ?? stateDir, "antigravity-app-data"),
    ),
    antigravitySkillsPaths: parsePathList(
      process.env.RALPH_ANTIGRAVITY_SKILLS_PATHS ?? fileConfig.antigravitySkillsPaths,
    ),
    antigravityAllowAll: parseBoolean(
      process.env.RALPH_ANTIGRAVITY_ALLOW_ALL ?? fileConfig.antigravityAllowAll,
      DEFAULT_CONFIG.antigravityAllowAll,
    ),
    antigravityStructuredFinish: parseBoolean(
      process.env.RALPH_ANTIGRAVITY_STRUCTURED_FINISH ?? fileConfig.antigravityStructuredFinish,
      DEFAULT_CONFIG.antigravityStructuredFinish,
    ),
    antigravityMockResponse:
      process.env.RALPH_ANTIGRAVITY_MOCK_RESPONSE ??
      fileConfig.antigravityMockResponse ??
      DEFAULT_CONFIG.antigravityMockResponse,
    antigravityRequestDelayMs: parseNonNegativeInt(
      process.env.RALPH_ANTIGRAVITY_REQUEST_DELAY_MS ?? fileConfig.antigravityRequestDelayMs,
      DEFAULT_CONFIG.antigravityRequestDelayMs,
    ),
    loopGoalsEnabled: parseBoolean(
      process.env.RALPH_LOOP_GOALS ?? fileConfig.loopGoalsEnabled,
      DEFAULT_CONFIG.loopGoalsEnabled,
    ),
    goalTokenBudget: parseOptionalPositiveInt(
      process.env.RALPH_GOAL_TOKEN_BUDGET ?? fileConfig.goalTokenBudget,
      DEFAULT_CONFIG.goalTokenBudget,
    ),
    freshThreadPerTurn: parseBoolean(
      process.env.RALPH_FRESH_THREAD_PER_TURN ?? fileConfig.freshThreadPerTurn,
      DEFAULT_CONFIG.freshThreadPerTurn,
    ),
    recoverOnSafetyStop: parseBoolean(
      process.env.RALPH_RECOVER_ON_SAFETY_STOP ??
        fileConfig.recoverOnSafetyStop ??
        fileConfig.compilerRecoveryOnSafetyStop,
      DEFAULT_CONFIG.recoverOnSafetyStop,
    ),
    safetyStopRecoveryMax: parseNonNegativeInt(
      process.env.RALPH_SAFETY_STOP_RECOVERY_MAX ?? fileConfig.safetyStopRecoveryMax,
      DEFAULT_CONFIG.safetyStopRecoveryMax,
    ),
    eventLogScope: normalizeEventLogScope(
      process.env.RALPH_EVENT_LOG_SCOPE ?? fileConfig.eventLogScope ?? DEFAULT_CONFIG.eventLogScope,
    ),
    autoCommitOnPassingChecks: parseBoolean(
      process.env.RALPH_AUTO_COMMIT_ON_PASSING_CHECKS ?? fileConfig.autoCommitOnPassingChecks,
      DEFAULT_CONFIG.autoCommitOnPassingChecks,
    ),
    testTimeoutRetries: parseNonNegativeInt(
      process.env.RALPH_TEST_TIMEOUT_RETRIES ?? fileConfig.testTimeoutRetries,
      DEFAULT_CONFIG.testTimeoutRetries,
    ),
    useExistingWorkdir: parseBoolean(
      process.env.RALPH_USE_EXISTING_WORKDIR ?? fileConfig.useExistingWorkdir,
      DEFAULT_CONFIG.useExistingWorkdir,
    ),
    codexHome,
    sessionIsolation: validatedSessionIsolation,
    resourceLimits,
    progressPace: normalizeProgressPace(fileConfig.progressPace),
  };
}

async function loadConfigFile() {
  try {
    const raw = await fs.readFile(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return {};
    }
    throw error;
  }
}

async function loadPromptPartials() {
  const partials = {};
  const sidecarBasePath = buildSidecarTemplateBasePath(CONFIG_PATH);

  for (const [kind, definition] of Object.entries(PARTIAL_TEMPLATE_KINDS)) {
    const candidates = [
      `${sidecarBasePath}.${definition.fileSuffix}.md`,
      path.join(DEFAULT_TEMPLATE_DIR, definition.defaultFileName),
    ];
    const loaded = await readFirstExistingFile(candidates);
    if (loaded) {
      partials[kind] = loaded;
    }
  }

  partials.phasePrompts = {};
  partials.phaseGoals = {};
  partials.phaseStagePrompts = {};
  partials.phaseStageGoals = {};
  for (const phase of CONFIG.phases ?? []) {
    if (phase.promptTemplate) {
      const loaded = await readFirstExistingFile([
        `${sidecarBasePath}.${phase.promptTemplate}.md`,
        ...(phase.promptTemplate === "default" ? [] : [`${sidecarBasePath}.default.md`]),
        path.join(DEFAULT_TEMPLATE_DIR, "default.md"),
      ]);
      if (loaded) {
        partials.phasePrompts[phase.name] = loaded;
      }
    }
    partials.phaseStagePrompts[phase.name] = {};
    for (const [stage, templateName] of Object.entries(phase.promptTemplates ?? {})) {
      const loaded = await readFirstExistingFile([
        `${sidecarBasePath}.${templateName}.md`,
        path.join(DEFAULT_TEMPLATE_DIR, `${templateName}.md`),
      ]);
      if (loaded) {
        partials.phaseStagePrompts[phase.name][stage] = loaded;
      }
    }
    if (phase.goalTemplate) {
      const loaded = await readFirstExistingFile([
        `${sidecarBasePath}.${phase.goalTemplate}.md`,
        path.join(DEFAULT_TEMPLATE_DIR, `${phase.goalTemplate}.md`),
      ]);
      if (loaded) {
        partials.phaseGoals[phase.name] = loaded;
      }
    }
    partials.phaseStageGoals[phase.name] = {};
    for (const [stage, templateName] of Object.entries(phase.goalTemplates ?? {})) {
      const loaded = await readFirstExistingFile([
        `${sidecarBasePath}.${templateName}.md`,
        path.join(DEFAULT_TEMPLATE_DIR, `${templateName}.md`),
      ]);
      if (loaded) {
        partials.phaseStageGoals[phase.name][stage] = loaded;
      }
    }
  }

  return partials;
}

function buildSidecarTemplateBasePath(configPath) {
  const directory = path.dirname(configPath);
  const basename = path.basename(configPath);
  const stem = basename.endsWith(".config.json")
    ? basename.slice(0, -".config.json".length)
    : basename.endsWith(".json")
      ? basename.slice(0, -".json".length)
      : basename;
  return path.join(directory, stem);
}

async function readFirstExistingFile(filePaths) {
  for (const filePath of filePaths) {
    try {
      return {
        path: filePath,
        content: await fs.readFile(filePath, "utf8"),
      };
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        continue;
      }
      throw error;
    }
  }
  return null;
}

class CodexAppServerClient {
  constructor({ codexPath, configOverrides = null, spawnOptions = {} }) {
    this.codexPath = codexPath || "codex";
    this.configOverrides = configOverrides;
    this.spawnOptions = spawnOptions;
    this.onNotification = null;
    this.onFailure = null;
    this.failure = null;
    this.child = null;
    this.readline = null;
    this.nextRequestId = 1;
    this.pending = new Map();
    this.stderrChunks = [];
    this.closing = false;
  }

  async initialize() {
    this.start();
    await this.request("initialize", {
      clientInfo: {
        name: "ralph",
        title: "Ralph Runner",
        version: "0.1.0",
      },
      capabilities: {
        experimentalApi: true,
      },
    });
    this.notify("initialized", {});
  }

  start() {
    if (this.child) {
      return;
    }

    const commandArgs = ["app-server", "--listen", "stdio://"];
    appendSerializedConfigOverrides(commandArgs, this.configOverrides);
    const child = spawnTracked(this.codexPath, commandArgs, {
      cwd: process.cwd(),
      env: process.env,
      ...this.spawnOptions,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;

    child.stderr.on("data", (chunk) => {
      this.stderrChunks.push(chunk.toString());
      if (this.stderrChunks.length > 40) {
        this.stderrChunks.splice(0, this.stderrChunks.length - 40);
      }
    });
    child.on("error", (error) => this.rejectAll(error));
    child.on("exit", (code, signal) => {
      if (!this.closing) {
        const detail = signal ? `signal ${signal}` : `code ${code ?? 1}`;
        this.rejectAll(agentExitError(`codex app-server exited with ${detail}: ${this.stderrTail()}`, signal, code));
      }
    });

    this.readline = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    });
    this.readLoop();
  }

  readLoop() {
    (async () => {
      for await (const line of this.readline) {
        if (!line.trim()) {
          continue;
        }
        this.handleMessage(JSON.parse(line));
      }
    })().catch((error) => this.rejectAll(error));
  }

  handleMessage(message) {
    if (!message || typeof message !== "object") return;
    if (message.method) {
      if (message.id == null) {
        this.onNotification?.(message);
      } else {
        // Server requests have a separate ID namespace from our RPCs. Never
        // accidentally resolve a pending RPC or silently grant an approval.
        this.writeMessage({ id: message.id, error: { code: -32601,
          message: "Ralph cannot answer interactive app-server requests." } });
        this.rejectAll(new Error(`Codex requires host interaction: ${message.method}`));
      }
      return;
    }
    if (message.id == null) return;

    const key = String(message.id);
    const pending = this.pending.get(key);
    if (!pending) {
      return;
    }
    this.pending.delete(key);

    if (message.error) {
      pending.reject(new Error(formatJsonRpcError(pending.method, message.error)));
      return;
    }
    pending.resolve(message.result ?? {});
  }

  request(method, params = {}) {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closing) return Promise.reject(new Error("Codex app-server client is closed."));
    const id = this.nextRequestId;
    this.nextRequestId += 1;
    const key = String(id);

    const promise = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(key);
        reject(new Error(`${method} timed out waiting for codex app-server`));
      }, 60000);
      this.pending.set(key, {
        method,
        resolve: (value) => {
          clearTimeout(timeout);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timeout);
          reject(error);
        },
      });
    });

    try {
      this.writeMessage({ id, method, params });
    } catch (error) {
      const pending = this.pending.get(key);
      this.pending.delete(key);
      pending?.reject(error);
    }

    return promise;
  }

  notify(method, params = {}) {
    this.writeMessage({ method, params });
  }

  writeMessage(message) {
    if (!this.child?.stdin?.writable) {
      throw new Error(`codex app-server stdin is not writable: ${this.stderrTail()}`);
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async close() {
    const child = this.child;
    if (!child) {
      return;
    }

    this.closing = true;
    this.rejectAll(new Error("Codex app-server client closed."));
    this.child = null;
    this.readline?.close();
    if (child.stdin?.writable) {
      child.stdin.end();
    }
    terminateChildProcess(child);

    await new Promise((resolve) => {
      if (child.exitCode != null || child.signalCode != null) {
        resolve();
        return;
      }
      const timeout = setTimeout(resolve, 1000);
      child.once("exit", () => {
        clearTimeout(timeout);
        resolve();
      });
    });
    terminateChildProcess(child, "SIGKILL");
    await cleanupChildResourceScope(child);
  }

  rejectAll(error) {
    this.failure ??= error;
    for (const [key, pending] of this.pending.entries()) {
      this.pending.delete(key);
      pending.reject(error);
    }
    this.onFailure?.(error);
  }

  stderrTail() {
    return this.stderrChunks.join("").trim();
  }
}

function formatJsonRpcError(method, error) {
  if (!error || typeof error !== "object") {
    return `${method} failed: ${String(error)}`;
  }
  const code = error.code == null ? "unknown" : error.code;
  const message = typeof error.message === "string" ? error.message : JSON.stringify(error);
  return `${method} failed (${code}): ${message}`;
}

function summarizeEvent(event) {
  if (event.type === "thread.started") {
    return `thread.started ${event.thread_id}`;
  }
  if (event.type === "turn.started") {
    return "turn.started";
  }
  if (event.type === "turn.completed") {
    return `turn.completed ${formatUsage(event.usage ?? {})}`;
  }
  if (event.type === "turn.failed") {
    return `turn.failed ${previewText(event.error.message)}`;
  }
  if (event.type === "error") {
    return `error ${previewText(event.message)}`;
  }
  if (event.type === "codex.session.token_count") {
    return `token_count ${formatUsage(event.usage ?? {})}`;
  }
  if (event.type === "claude.limit_wait") {
    return `limit_wait ${Math.ceil((event.wait_ms ?? 0) / 60000)}m ${previewText(event.message ?? "")}`;
  }
  if (event.type === "claude.goal_status") {
    return `goal_status ${event.status ?? (event.met ? "complete" : "incomplete")} ${previewText(event.reason ?? "")}`;
  }
  if (event.type === "claude.goal_continue") {
    return `goal_continue attempt=${event.attempt ?? "?"} ${previewText(event.reason ?? "")}`;
  }
  if (event.type === "claude.compaction_started") {
    return `compaction_started trigger=${event.trigger ?? "unknown"} attempt=${event.attempt ?? "?"}`;
  }
  if (event.type === "claude.compaction_completed") {
    return `compaction_completed trigger=${event.trigger ?? "unknown"} ` +
      `attempt=${event.attempt ?? "?"} boundary=${event.boundary_observed ? "observed" : "missing"}`;
  }
  if (event.type === "claude.compaction_failed") {
    return `compaction_failed trigger=${event.trigger ?? "unknown"} ` +
      `${previewText(event.error?.message ?? "")}`;
  }
  if (event.type === "ralph.limit_wait") {
    return `limit_wait ${formatDurationForLog(event.wait_ms ?? 0)} ${previewText(event.message ?? "")}`;
  }
  if (event.type === "ralph.limit_wait_bypassed") {
    return `limit_wait_bypassed ${event.reason ?? "unknown"}`;
  }
  if (event.type === "ralph.agent_recovery") {
    return `agent_recovery ${event.reason ?? "unknown"} attempt=${event.attempt ?? "?"}`;
  }
  if (!event.item) {
    return event.type;
  }
  return `${event.type} ${summarizeItem(event.item)}`;
}

function buildRalphPromptEventRecord({ prompt, threadId, turnNumber }) {
  if (!prompt) {
    return null;
  }

  return {
    recordedAt: new Date().toISOString(),
    threadId,
    turnNumber,
    eventType: "ralph.prompt",
    event: {
      type: "ralph.prompt",
      sender: "ralph",
      prompt,
    },
  };
}

function buildRalphLimitWaitEventRecord({
  provider,
  threadId,
  turnNumber,
  waitMs,
  resumeAt = null,
  message,
  attempt,
  reason,
}) {
  if (!Number.isFinite(waitMs) || waitMs <= 0) {
    return null;
  }

  return {
    recordedAt: new Date().toISOString(),
    threadId,
    turnNumber,
    eventType: "ralph.limit_wait",
    event: {
      type: "ralph.limit_wait",
      sender: "ralph",
      provider,
      reason,
      attempt,
      wait_ms: waitMs,
      ...(resumeAt ? { resume_at: resumeAt } : {}),
      message,
    },
  };
}

function buildRalphLimitWaitBypassEventRecord({
  provider,
  threadId,
  turnNumber,
  reason,
  resumeAt,
}) {
  return {
    recordedAt: new Date().toISOString(),
    threadId,
    turnNumber,
    eventType: "ralph.limit_wait_bypassed",
    event: {
      type: "ralph.limit_wait_bypassed",
      sender: "ralph",
      provider,
      reason,
      resume_at: resumeAt,
    },
  };
}

function buildRalphAgentRecoveryEventRecord({ provider, threadId, turnNumber, message, attempt, reason }) {
  return {
    recordedAt: new Date().toISOString(),
    threadId,
    turnNumber,
    eventType: "ralph.agent-recovery",
    event: {
      type: "ralph.agent_recovery",
      sender: "ralph",
      provider,
      reason,
      attempt,
      message,
    },
  };
}

function buildRalphTestStatusEventRecord({ testStatus, threadId, turnNumber }) {
  if (!testStatus) {
    return null;
  }

  return {
    recordedAt: new Date().toISOString(),
    threadId,
    turnNumber,
    eventType: "ralph.test-status",
    event: {
      type: "ralph.test-status",
      sender: "ralph",
      testStatus,
    },
  };
}

function buildRalphPhaseStatusEventRecord({
  phaseStatus,
  agentProfile = null,
  threadId,
  turnNumber,
  action = "checked",
}) {
  if (!phaseStatus) {
    return null;
  }

  return {
    recordedAt: new Date().toISOString(),
    threadId,
    turnNumber,
    eventType: "ralph.phase-status",
    event: {
      type: "ralph.phase-status",
      sender: "ralph",
      action,
      phaseStatus,
      ...(agentProfile ? { agentProfile } : {}),
    },
  };
}

function buildRalphGoalEventRecord({ action, goal, threadId, turnNumber, testStatus = null }) {
  if (!goal) {
    return null;
  }

  return {
    recordedAt: new Date().toISOString(),
    threadId,
    turnNumber,
    eventType: "ralph.goal",
    event: {
      type: "ralph.goal",
      sender: "ralph",
      action,
      goal,
      ...(testStatus ? { testStatus } : {}),
    },
  };
}

function buildRalphTurnRestartEventRecord({ threadId, turnNumber, previousTurnsCompleted, reason }) {
  return {
    recordedAt: new Date().toISOString(),
    threadId,
    turnNumber,
    eventType: "ralph.turn-restart",
    event: {
      type: "ralph.turn-restart",
      sender: "ralph",
      previousTurnsCompleted,
      reason,
    },
  };
}

function applyThreadIdToPendingRecords(eventRecords, threadId) {
  if (!threadId) {
    return;
  }

  for (const record of eventRecords) {
    if (!record.threadId) {
      record.threadId = threadId;
    }
  }
}

function summarizeItem(item) {
  if (item.type === "agent_message") {
    return `agent_message ${previewText(item.text)}`;
  }
  if (item.type === "reasoning") {
    return `reasoning ${previewText(item.text)}`;
  }
  if (item.type === "command_execution") {
    const status = item.exit_code == null ? item.status : `${item.status} exit=${item.exit_code}`;
    const detail = item.aggregated_output ? previewText(item.aggregated_output) : item.command;
    return `command_execution ${status} ${previewText(detail)}`;
  }
  if (item.type === "file_change") {
    const changes = item.changes.map((change) => `${change.kind}:${change.path}`).join(", ");
    return `file_change ${item.status} ${previewText(changes)}`;
  }
  if (item.type === "mcp_tool_call") {
    const detail = item.error?.message ?? `${item.server}/${item.tool}`;
    return `mcp_tool_call ${item.status} ${previewText(detail)}`;
  }
  if (item.type === "web_search") {
    return `web_search ${previewText(item.query)}`;
  }
  if (item.type === "todo_list") {
    const todos = item.items
      .map((todo) => `${todo.completed ? "[x]" : "[ ]"} ${todo.text}`)
      .join("; ");
    return `todo_list ${previewText(todos)}`;
  }
  if (item.type === "error") {
    return `error ${previewText(item.message)}`;
  }
  return previewText(JSON.stringify(item));
}

function formatUsage(usage) {
  const input = usage.input_tokens ?? usage.promptTokenCount ?? usage.prompt_token_count ?? 0;
  const output = usage.output_tokens ?? usage.candidatesTokenCount ?? usage.candidates_token_count ?? 0;
  const reasoning = usage.reasoning_output_tokens ?? usage.thoughtsTokenCount ?? usage.thoughts_token_count ?? 0;
  const total = usage.total_tokens ?? usage.totalTokenCount ?? usage.total_token_count ?? input + output + reasoning;
  const cached = usage.cached_input_tokens ?? usage.cachedContentTokenCount ?? usage.cached_content_token_count ?? 0;
  return [
    `total=${total}`,
    `input=${input}`,
    `output=${output}`,
    `cached=${cached}`,
    ...(reasoning ? [`reasoning=${reasoning}`] : []),
  ].join(" ");
}

function previewText(text) {
  const firstLine = textForPreview(text)
    .split(/\r?\n/, 1)[0]
    .replace(/\s+/g, " ")
    .trim();
  if (!firstLine) {
    return "[no output]";
  }
  if (firstLine.length <= 80) {
    return firstLine;
  }
  return `${firstLine.slice(0, 80)}...`;
}

function textForPreview(value) {
  if (value == null) {
    return "";
  }
  if (typeof value === "string") {
    return structuredTextStringValue(value);
  }
  if (Array.isArray(value)) {
    return joinTextParts(value.map((entry) => textForPreview(entry)));
  }
  if (typeof value === "object") {
    if (isCodexCommandOutputChunk(value)) {
      return value.output;
    }
    if (typeof value.text === "string") {
      return value.text;
    }
    if (typeof value.output === "string") {
      return value.output;
    }
    try {
      return JSON.stringify(value);
    } catch (_) {
      return String(value);
    }
  }
  return String(value);
}

function structuredTextStringValue(value) {
  const envelope = codexCommandOutputEnvelopeText(value);
  if (envelope != null) {
    return envelope;
  }
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== "[" && trimmed[0] !== "{")) {
    return value;
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (_) {
    return value;
  }
  return isStructuredTextPayload(parsed) || isCodexCommandOutputChunk(parsed)
    ? textForPreview(parsed)
    : value;
}

function codexCommandOutputEnvelopeText(value) {
  const text = String(value ?? "");
  const match = text.match(/^([\s\S]*?\bOutput:\r?\n)(\{[\s\S]*\})\s*$/);
  if (!match) {
    return null;
  }
  const chunk = parseCodexCommandOutputChunk(match[2]);
  return chunk ? `${match[1]}${chunk.output}` : null;
}

function parseCodexCommandOutputChunk(value) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed || trimmed[0] !== "{") {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    return isCodexCommandOutputChunk(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function isCodexCommandOutputChunk(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof value.output === "string" &&
      (typeof value.chunk_id === "string" ||
        Object.prototype.hasOwnProperty.call(value, "wall_time_seconds") ||
        Object.prototype.hasOwnProperty.call(value, "session_id") ||
        Object.prototype.hasOwnProperty.call(value, "exit_code") ||
        Object.prototype.hasOwnProperty.call(value, "original_token_count")),
  );
}

function isStructuredTextPayload(value) {
  if (Array.isArray(value)) {
    return value.length > 0 && value.every(isStructuredTextPayload);
  }
  const type = typeof value?.type === "string" ? value.type : "";
  return Boolean(
    value &&
      typeof value === "object" &&
      (type === "input_text" || type === "output_text") &&
      (typeof value.text === "string" || typeof value.output === "string"),
  );
}

function joinTextParts(parts) {
  const filtered = parts.filter((part) => part !== "");
  let result = "";
  for (const part of filtered) {
    if (result && !/[\r\n]$/.test(result) && !/^[\r\n]/.test(part)) {
      result += "\n";
    }
    result += part;
  }
  return result;
}

function getEventThreadId(event) {
  return typeof event.thread_id === "string" ? event.thread_id : null;
}

function buildEventLogPath(threadId) {
  if (CONFIG?.eventLogScope === "run") {
    return path.join(EVENTS_DIR_PATH, "run.jsonl");
  }
  if (!threadId) {
    return null;
  }
  const safeThreadId = threadId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(EVENTS_DIR_PATH, `${safeThreadId}.jsonl`);
}

async function flushEventLogBuffer(eventLogPath, eventRecords) {
  if (!eventLogPath || eventRecords.length === 0) {
    return;
  }
  const payload = eventRecords.map((record) => JSON.stringify(record)).join("\n");
  eventRecords.length = 0;
  await fs.appendFile(eventLogPath, `${payload}\n`, "utf8");
}

async function appendJsonLine(filePath, record) {
  await fs.appendFile(filePath, `${JSON.stringify(record)}\n`, "utf8");
}

async function appendRalphEventRecord(record) {
  if (!record) {
    return;
  }

  const eventLogPath = buildEventLogPath(record.threadId);
  if (!eventLogPath) {
    return;
  }
  await appendJsonLine(eventLogPath, record);
}

async function loadStageCountHints(state) {
  const hints = new Map();
  addStageCountHintsFromTestStatus(hints, state?.lastTestStatus);

  let files = [];
  try {
    files = await fs.readdir(EVENTS_DIR_PATH, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      await addStageCountHintsFromWorktree(hints);
      return hints;
    }
    throw error;
  }

  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith(".jsonl")) {
      continue;
    }
    const filePath = path.join(EVENTS_DIR_PATH, file.name);
    const raw = await readRecentText(filePath, STAGE_COUNT_HINTS_TAIL_BYTES);
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) {
        continue;
      }
      let record = null;
      try {
        record = JSON.parse(line);
      } catch {
        continue;
      }
      for (const testStatus of extractTestStatusesFromEventRecord(record)) {
        addStageCountHintsFromTestStatus(hints, testStatus);
      }
    }
  }

  await addStageCountHintsFromWorktree(hints);
  return hints;
}

function extractTestStatusesFromEventRecord(record) {
  const event = record?.event;
  const statuses = [];
  if (event?.testStatus) {
    statuses.push(event.testStatus);
  }
  if (event?.phaseStatus?.testStatus) {
    statuses.push(event.phaseStatus.testStatus);
  }
  for (const check of event?.phaseStatus?.checks ?? []) {
    if (check?.testStatus) {
      statuses.push(check.testStatus);
    }
  }
  return statuses;
}

function addStageCountHintsFromTestStatus(hints, testStatus) {
  if (normalizeTestSubset(testStatus?.targetSubset)) {
    return;
  }
  for (const stage of testStatus?.stages ?? []) {
    if (stage?.totalFromReport && hasStageCounts(stage)) {
      hints.set(stage.name, {
        name: stage.name, status: "pass", passed: stage.total, total: stage.total,
      });
      continue;
    }
    if (stage?.status !== "pass" || !hasStageCounts(stage) || stage.passed !== stage.total) {
      continue;
    }
    const previous = hints.get(stage.name);
    if (!previous || stage.total > previous.total) {
      hints.set(stage.name, {
        name: stage.name,
        status: "pass",
        passed: stage.total,
        total: stage.total,
      });
    }
  }
  addInferredStageCountHintFromStatus(hints, testStatus);
}

function addInferredStageCountHintFromStatus(hints, testStatus) {
  const stages = Array.isArray(testStatus?.stages) ? testStatus.stages : [];
  if (!stages.length || !Number.isFinite(testStatus?.testsTotal) || testStatus.testsTotal <= 0) {
    return;
  }
  const targetStage =
    normalizeStageName(testStatus.targetStage) ??
    normalizeStageName(testStatus.failingStage) ??
    stages.find((stage) => stage.status === "fail")?.name ??
    stages.at(-1)?.name;
  const targetIndex = stages.findIndex((stage) => stage.name === targetStage);
  if (targetIndex < 0) {
    return;
  }

  let knownOtherTotal = 0;
  for (const [index, stage] of stages.entries()) {
    if (index === targetIndex) {
      continue;
    }
    const known = hasStageCounts(stage) ? stage : hints.get(stage.name);
    if (!hasStageCounts(known)) {
      return;
    }
    knownOtherTotal += known.total;
  }

  const inferredTotal = Math.max(0, testStatus.testsTotal - knownOtherTotal);
  if (inferredTotal <= 0) {
    return;
  }
  const target = stages[targetIndex];
  if (target.totalFromReport) return;
  const previous = hints.get(target.name);
  const total = Math.max(inferredTotal, target.total ?? 0);
  if (!previous || total > previous.total) {
    hints.set(target.name, {
      name: target.name,
      status: "pass",
      passed: total,
      total,
    });
  }
}

async function addStageCountHintsFromWorktree(hints) {
  if (!CONFIG?.workdir || !Array.isArray(TEST_STAGE_NAMES)) {
    return;
  }
  for (const stage of TEST_STAGE_NAMES) {
    const stageName = normalizeStageName(stage);
    if (!stageName) {
      continue;
    }
    const total = await countTestFiles(path.join(CONFIG.workdir, stageName, "tests"));
    if (total <= 0) {
      continue;
    }
    hints.set(stageName, {
      name: stageName,
      status: "pass",
      passed: total,
      total,
    });
  }
}

async function countTestFiles(rootDir) {
  let entries = [];
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      return 0;
    }
    throw error;
  }

  let total = 0;
  for (const entry of entries) {
    const entryPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      total += await countTestFiles(entryPath);
    } else if (entry.isFile() && entry.name.endsWith(".t")) {
      total += 1;
    }
  }
  return total;
}

async function loadState() {
  try {
    const raw = await fs.readFile(STATE_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return {
      threadId: typeof parsed.threadId === "string" ? parsed.threadId : null,
      threadAgent: normalizeAgentProfileState(parsed.threadAgent),
      eventLogPath: typeof parsed.eventLogPath === "string" ? parsed.eventLogPath : null,
      turnsCompleted: Number.isInteger(parsed.turnsCompleted)
        ? parsed.turnsCompleted
        : 0,
      lastExitCode: Number.isInteger(parsed.lastExitCode) ? parsed.lastExitCode : null,
      lastTestStatus:
        parsed.lastTestStatus && typeof parsed.lastTestStatus === "object"
          ? parsed.lastTestStatus
          : null,
      pendingVerification: normalizeStageName(parsed.pendingVerification),
      repairBase: /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(parsed.repairBase) ? parsed.repairBase : null,
      activeStage: normalizeStageName(parsed.activeStage),
      activeSubset: normalizeTestSubset(parsed.activeSubset),
      activePhase: typeof parsed.activePhase === "string" ? parsed.activePhase : null,
      phaseAttempted: parsed.phaseAttempted === true,
      pendingCheckpoint: normalizePendingCheckpoint(parsed.pendingCheckpoint),
      checkpointReview: normalizeCheckpointReviewState(parsed.checkpointReview),
      activeTurn: normalizeActiveTurnState(parsed.activeTurn),
      codexGoalInterruption: normalizeCodexProviderInterruption(parsed.codexGoalInterruption),
    };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return {
        threadId: null,
        threadAgent: null,
        eventLogPath: null,
        turnsCompleted: 0,
        lastExitCode: null,
        lastTestStatus: null,
        activeStage: CONFIG.initialStage,
        activeSubset: CONFIG.initialSubset,
        activePhase: null,
        phaseAttempted: false,
        pendingCheckpoint: null,
        checkpointReview: null,
        activeTurn: null,
      };
    }
    throw error;
  }
}

function normalizeActiveTurnState(value) {
  if (!value || typeof value !== "object") {
    return null;
  }
  const turnNumber = Number.isInteger(value.turnNumber) ? value.turnNumber : null;
  const phase = typeof value.phase === "string" ? value.phase : null;
  if (!turnNumber || !phase) {
    return null;
  }
  return {
    turnNumber,
    phase,
    stage: normalizeStageName(value.stage),
    subset: normalizeTestSubset(value.subset),
    startedClean: value.startedClean === true,
    cleanupOnly: value.cleanupOnly === true,
    ...(typeof value.storageBlocked === "string" ? { storageBlocked: value.storageBlocked } : {}),
    agent: normalizeAgentProfileState(value.agent),
    status: ["running", "failed"].includes(value.status) ? value.status : null,
    startedAt: typeof value.startedAt === "string" ? value.startedAt : null,
    endedAt: typeof value.endedAt === "string" ? value.endedAt : null,
    error: typeof value.error === "string" ? value.error : null,
    errorKind: ["safety_stop", "codex_safety_stop"].includes(value.errorKind) ? value.errorKind : null,
  };
}

function getMatchingActiveTurnContext(state, { turnNumber, phase, stage, subset }) {
  const activeTurn = state?.activeTurn;
  if (!activeTurn || activeTurn.turnNumber !== turnNumber) {
    return null;
  }
  if (activeTurn.phase !== phase?.name) {
    return null;
  }
  if ((activeTurn.stage ?? null) !== (normalizeStageName(stage) ?? null)) {
    return null;
  }
  if ((activeTurn.subset ?? null) !== (normalizeTestSubset(subset) ?? null)) {
    return null;
  }
  return activeTurn;
}

async function findLatestEventLogThreadId() {
  const files = [];
  if (CONFIG.eventLogScope === "run") {
    files.push(path.join(EVENTS_DIR_PATH, "run.jsonl"));
  } else {
    try {
      const names = (await fs.readdir(EVENTS_DIR_PATH)).filter((name) => name.endsWith(".jsonl"));
      const stats = await Promise.all(
        names.map(async (name) => {
          const filePath = path.join(EVENTS_DIR_PATH, name);
          return { filePath, mtimeMs: (await fs.stat(filePath)).mtimeMs };
        }),
      );
      stats.sort((a, b) => b.mtimeMs - a.mtimeMs);
      files.push(...stats.map((entry) => entry.filePath));
    } catch (error) {
      if (error?.code !== "ENOENT") {
        throw error;
      }
    }
  }

  for (const filePath of files) {
    let raw;
    try {
      raw = await readRecentText(filePath, 4 * 1024 * 1024);
    } catch (error) {
      if (error?.code === "ENOENT") {
        continue;
      }
      throw error;
    }
    const lines = raw.split(/\r?\n/);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index].trim();
      if (!line) {
        continue;
      }
      let record;
      try {
        record = JSON.parse(line);
      } catch (_) {
        continue;
      }
      const threadId = record?.threadId ?? record?.event?.thread_id ?? null;
      if (typeof threadId === "string" && threadId) {
        return threadId;
      }
    }
  }
  return null;
}

async function reconcileTurnsCompletedWithEventLog(state) {
  const stateTurn = Number.isInteger(state?.turnsCompleted) ? state.turnsCompleted : 0;
  const latestEventTurn = await latestEventLogTurnNumber(state);
  if (latestEventTurn > stateTurn) {
    log(
      `Event log already contains turn ${latestEventTurn}; ` +
        `using it instead of state turnsCompleted ${stateTurn}.`,
    );
    await appendRalphEventRecord(buildRalphTurnRestartEventRecord({
      threadId: state?.threadId ?? null,
      turnNumber: latestEventTurn,
      previousTurnsCompleted: stateTurn,
      reason: "event-log-ahead-of-state",
    }));
    state.turnsCompleted = latestEventTurn;
    return latestEventTurn;
  }
  return stateTurn;
}

async function latestEventLogTurnNumber(state) {
  const eventLogPath = state?.eventLogPath ?? buildEventLogPath(state?.threadId);
  if (!eventLogPath) {
    return 0;
  }
  try {
    const tail = await readRecentText(eventLogPath, EVENT_LOG_TURN_TAIL_BYTES);
    const latestFromTail = latestTurnNumberFromJsonlText(tail);
    if (latestFromTail > 0) {
      return latestFromTail;
    }
  } catch (error) {
    if (error?.code === "ENOENT") {
      return 0;
    }
    throw error;
  }

  let latest = 0;
  try {
    for await (const record of readJsonlRecords(eventLogPath)) {
      if (Number.isInteger(record?.turnNumber) && record.turnNumber > latest) {
        latest = record.turnNumber;
      }
    }
  } catch (error) {
    if (error?.code === "ENOENT") {
      return 0;
    }
    throw error;
  }
  return latest;
}

function latestTurnNumberFromJsonlText(text) {
  const lines = text.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const record = parseJsonlRecord(lines[index]);
    if (Number.isInteger(record?.turnNumber) && record.turnNumber > 0) {
      return record.turnNumber;
    }
  }
  return 0;
}

async function* readJsonlRecords(filePath) {
  const lines = readline.createInterface({
    input: createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    let record;
    try {
      record = JSON.parse(line);
    } catch (_) {
      continue;
    }
    yield record;
  }
}

async function saveState(state) {
  await fs.writeFile(STATE_PATH, JSON.stringify(state, null, 2), "utf8");
}

async function assertDirectoryExists(directoryPath) {
  const stat = await fs.stat(directoryPath);
  if (!stat.isDirectory()) {
    throw new Error(`${directoryPath} is not a directory`);
  }
}

async function discoverStageNames(workdir, extraStages = []) {
  const entries = await fs.readdir(workdir, { withFileTypes: true });
  const stages = entries
    .filter((entry) => entry.isDirectory() && /^pa\d+$/.test(entry.name))
    .map((entry) => entry.name);
  const experimentalStages = await readExperimentalStageNames(workdir);
  const configuredExtraStages = new Set(extraStages.map((stage) => normalizeStageName(stage)).filter(Boolean));
  return Array.from(new Set([
    ...stages
    .filter((stage) => !experimentalStages.has(stage))
    .filter((stage) => !configuredExtraStages.has(stage)),
    ...stages.filter((stage) => configuredExtraStages.has(stage)),
  ])).sort(compareStageNames);
}

async function discoverAutoTestSubsets(workdir) {
  const subsets = new Map();
  if (!isSliceDriverMode() || !CONFIG.autoTestSubsets) {
    return subsets;
  }

  for (const stage of TEST_STAGE_NAMES) {
    const stageSubsets = await discoverStageAutoTestSubsets(workdir, stage);
    if (stageSubsets.length > 0) {
      subsets.set(stage, stageSubsets);
    }
  }
  return subsets;
}

async function discoverStageAutoTestSubsets(workdir, stage) {
  const stageDir = path.join(workdir, stage);
  const testsDir = path.join(stageDir, "tests");
  const testPaths = (await listTestFiles(testsDir))
    .filter((filePath) => isRequiredAutoTestFile(testsDir, filePath));
  const courseDir = path.join(stageDir, "course", stage);
  const coursePaths = (await listTestFiles(courseDir))
    .filter((filePath) => isRequiredAutoTestFile(courseDir, filePath));
  const total = testPaths.length + coursePaths.length;
  if (total <= CONFIG.autoTestSubsetThreshold) {
    return [];
  }

  const groups = new Map();
  for (const filePath of testPaths) {
    const relative = path.relative(testsDir, filePath).split(path.sep).join("/");
    const directory = path.dirname(relative).replace(/^\.$/, "");
    const basename = path.basename(relative);
    const prefix = getTestFilePrefix(basename);
    const groupPath = directory ? `tests/${directory}/${prefix}-*.t` : `tests/${prefix}-*.t`;
    const groupFiles = groups.get(groupPath) ?? [];
    groupFiles.push(directory ? `tests/${directory}/${basename}` : `tests/${basename}`);
    groups.set(groupPath, groupFiles);
  }

  const groupEntries = [];
  for (const [groupPath, groupFiles] of groups.entries()) {
    groupEntries.push({
      path: groupPath,
      files: groupFiles.sort(compareTestSubsetNames),
    });
  }
  groupEntries.sort((left, right) => compareTestSubsetNames(left.path, right.path));
  if (coursePaths.length > 0) {
    groupEntries.push({
      path: `course/${stage}/*.t`,
      files: coursePaths.map((filePath) => path.relative(courseDir, filePath).split(path.sep).join("/")),
    });
  }

  if (CONFIG.autoTestSubsetTargetFiles > 0) {
    return batchAutoTestSubsetGroups(groupEntries, CONFIG.autoTestSubsetTargetFiles);
  }

  const result = [];
  const maxFiles = CONFIG.autoTestSubsetMaxFiles;
  for (const group of groupEntries) {
    if (maxFiles > 0 && group.files.length > 1 && group.files.length <= maxFiles) {
      result.push(...group.files);
    } else {
      result.push(group.path);
    }
  }
  result.sort(compareTestSubsetNames);
  return result;
}

function batchAutoTestSubsetGroups(groups, targetFiles) {
  const result = [];
  let currentPaths = [];
  let currentCount = 0;

  const flush = () => {
    if (currentPaths.length === 0) {
      return;
    }
    result.push(currentPaths.join(" "));
    currentPaths = [];
    currentCount = 0;
  };

  for (const group of groups) {
    const groupCount = Math.max(1, group.files.length);
    if (currentPaths.length > 0 && currentCount + groupCount > targetFiles) {
      flush();
    }
    currentPaths.push(group.path);
    currentCount += groupCount;
    if (currentCount >= targetFiles) {
      flush();
    }
  }
  flush();
  return result;
}

async function listTestFiles(root) {
  try {
    const stat = await fs.stat(root);
    if (!stat.isDirectory()) {
      return [];
    }
  } catch (error) {
    if (error?.code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const result = [];
  await collectTestFilesRecursive(root, result);
  return result.sort();
}

function isRequiredAutoTestFile(root, filePath) {
  const relative = path.relative(root, filePath).split(path.sep).join("/");
  return !isOptionalAutoTestPattern(relative);
}

function buildRequiredAutoTestSubset(subsetName) {
  return splitTestSubsetPatterns(subsetName)
    .filter((pattern) => !isOptionalAutoTestPattern(pattern))
    .join(" ");
}

function isOptionalAutoTestPattern(pattern) {
  const segments = String(pattern ?? "")
    .split("/")
    .map((segment) => segment.trim())
    .filter(Boolean);
  return segments.includes("debuginfo");
}

async function collectTestFilesRecursive(directory, result) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await collectTestFilesRecursive(entryPath, result);
    } else if (entry.isFile() && entry.name.endsWith(".t")) {
      result.push(entryPath);
    }
  }
}

function getTestFilePrefix(fileName) {
  const match = fileName.match(/^([0-9]+)-/);
  return match ? match[1] : "misc";
}

function compareTestSubsetNames(left, right) {
  const leftKey = testSubsetSortKey(left);
  const rightKey = testSubsetSortKey(right);
  if (leftKey.prefix !== rightKey.prefix) {
    return leftKey.prefix - rightKey.prefix;
  }
  return left.localeCompare(right);
}

function testSubsetSortKey(name) {
  const match = String(name).match(/\/([0-9]+)-(?:\*|[^/]+)\.t$/);
  return {
    prefix: match ? Number.parseInt(match[1], 10) : Number.MAX_SAFE_INTEGER,
  };
}

function formatAutoTestSubsetSummary(subsets) {
  return Array.from(subsets.entries())
    .map(([stage, stageSubsets]) => `${stage}:${stageSubsets.length}`)
    .join(", ");
}

async function readExperimentalStageNames(workdir) {
  try {
    const makefile = await fs.readFile(path.join(workdir, "Makefile"), "utf8");
    const match = makefile.match(/^EXPERIMENTAL_PAS\s*\?=\s*(.+)$/m);
    if (!match) {
      return new Set();
    }
    return new Set(match[1].split(/\s+/).map((entry) => entry.trim()).filter(Boolean));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return new Set();
    }
    throw error;
  }
}

function compareStageNames(left, right) {
  return Number.parseInt(left.slice(2), 10) - Number.parseInt(right.slice(2), 10);
}

function buildRunName({ name, model, reasoningEffort }) {
  const parts = [
    sanitizeRunNamePart(name, "name"),
    sanitizeRunNamePart(model, "model"),
    sanitizeRunNamePart(reasoningEffort, "reasoningEffort"),
  ];
  return parts.join("-");
}

function generateProviderThreadId(provider) {
  return `${provider}-${randomUUID()}`;
}

function formatProviderLabel(provider) {
  if (provider === "agy") {
    return "Antigravity CLI";
  }
  if (provider === "codex") {
    return "Codex";
  }
  if (provider === "unreal") {
    return "Unreal Agent";
  }
  if (provider === "strands") {
    return "Strands";
  }
  if (provider === "antigravity") {
    return "Antigravity";
  }
  if (provider === "claude") {
    return "Claude";
  }
  return provider;
}

function sanitizeRunNamePart(value, label) {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) {
    throw new Error(`Config ${label} must be set`);
  }
  const sanitized = trimmed.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!sanitized) {
    throw new Error(`Config ${label} must contain at least one valid branch/directory character`);
  }
  return sanitized;
}

function deriveLegacyName(workdir) {
  if (!workdir) {
    return null;
  }
  return path.basename(path.resolve(process.cwd(), String(workdir)));
}

function deriveLegacyBaseDir(workdir) {
  if (!workdir) {
    return null;
  }
  return path.dirname(path.resolve(process.cwd(), String(workdir)));
}

function deriveLegacyStateBaseDir(stateDir) {
  if (!stateDir) {
    return null;
  }
  const resolved = path.resolve(process.cwd(), String(stateDir));
  const leaf = path.basename(resolved);
  return leaf.startsWith(".") ? resolved : path.dirname(resolved);
}

function normalizeCheckConfig(rawChecks, legacyTestCommand) {
  const checks = [];
  if (!rawChecks) {
    checks.push(normalizeCheckDefinition("tests", {
      command: legacyTestCommand,
      required: true,
      primary: true,
      kind: "test",
    }));
  } else if (Array.isArray(rawChecks)) {
    rawChecks.forEach((entry, index) => {
      const name = typeof entry === "string"
        ? entry
        : entry?.name ?? (index === 0 ? "tests" : `check${index + 1}`);
      const definition = typeof entry === "string" ? { command: entry } : entry;
      checks.push(normalizeCheckDefinition(name, definition));
    });
  } else if (typeof rawChecks === "object") {
    for (const [name, definition] of Object.entries(rawChecks)) {
      checks.push(normalizeCheckDefinition(name, definition));
    }
  } else {
    throw new Error("Config checks must be an object or array");
  }

  if (checks.length === 0) {
    throw new Error("Config checks must define at least one check");
  }

  if (checks.some((check) => check.primary)) {
    return checks.map((check) => ({
      ...check,
      kind: check.kind ?? (check.primary ? "test" : "generic"),
    }));
  }

  let primaryIndex = checks.findIndex((check) => check.name === "tests");
  if (primaryIndex < 0) {
    primaryIndex = 0;
  }
  return checks.map((check, index) => ({
    ...check,
    primary: index === primaryIndex,
    kind: check.kind ?? (index === primaryIndex ? "test" : "generic"),
  }));
}

function normalizeCheckDefinition(name, definition) {
  const value = typeof definition === "string" ? { command: definition } : definition;
  if (!value || typeof value !== "object") {
    throw new Error(`Config check ${name} must be an object or command string`);
  }
  const normalizedName = sanitizeIdentifier(name, "check name");
  const command = String(value.command ?? "").trim();
  if (!command) {
    throw new Error(`Config check ${normalizedName} must define a command`);
  }
  return {
    name: normalizedName,
    command,
    required: parseBoolean(value.required, true),
    primary: parseBoolean(value.primary, false),
    kind: typeof value.kind === "string" ? value.kind : null,
    dependsOn: normalizeCheckDependencyList(value.dependsOn, `checks.${normalizedName}.dependsOn`),
    targetStage: normalizeOptionalStageConfig(value.targetStage, `checks.${normalizedName}.targetStage`),
    onlyStages: normalizeStageList(value.onlyStages, `checks.${normalizedName}.onlyStages`),
    excludeStages: normalizeStageList(value.excludeStages, `checks.${normalizedName}.excludeStages`),
  };
}

function normalizePhaseConfig(rawPhases, checks) {
  if (!rawPhases) {
    const primary = checks.find((check) => check.primary) ?? checks[0];
    const phases = [
      normalizePhaseDefinition({
        name: "default",
        promptTemplate: "default",
        checks: [primary.name],
      }, checks),
    ];
    validatePhaseControlTargets(phases);
    return phases;
  }
  if (!Array.isArray(rawPhases) || rawPhases.length === 0) {
    throw new Error("Config phases must be a non-empty array");
  }
  const phases = rawPhases.map((phase, index) =>
    normalizePhaseDefinition({
      name: phase?.name ?? `phase${index + 1}`,
      ...phase,
    }, checks),
  );
  validatePhaseControlTargets(phases);
  return phases;
}

function normalizePhaseDefinition(phase, checks) {
  if (!phase || typeof phase !== "object") {
    throw new Error("Config phase must be an object");
  }
  const checkNames = new Set(checks.map((check) => check.name));
  const checksByName = new Map(checks.map((check) => [check.name, check]));
  const normalizedChecks = (Array.isArray(phase.checks) && phase.checks.length > 0
    ? phase.checks
    : checks.map((check) => check.name))
    .map((entry) => typeof entry === "string" ? entry : entry?.name)
    .filter(Boolean)
    .map((name) => sanitizeIdentifier(name, "phase check name"));
  for (const name of normalizedChecks) {
    if (!checkNames.has(name)) {
      throw new Error(`Config phase ${phase.name} references unknown check ${name}`);
    }
  }
  const earlierChecks = new Set();
  for (const name of normalizedChecks) {
    const check = checksByName.get(name);
    for (const dependencyName of check.dependsOn) {
      if (!checkNames.has(dependencyName)) {
        throw new Error(`Config check ${name} depends on unknown check ${dependencyName}`);
      }
      if (!normalizedChecks.includes(dependencyName)) {
        throw new Error(`Config check ${name} depends on ${dependencyName}, but ${dependencyName} is not in phase ${phase.name}`);
      }
      if (!earlierChecks.has(dependencyName)) {
        throw new Error(`Config check ${name} depends on ${dependencyName}, but ${dependencyName} is not earlier in phase ${phase.name}`);
      }
    }
    earlierChecks.add(name);
  }
  if (normalizedChecks.length === 0) {
    throw new Error(`Config phase ${phase.name} must include at least one check`);
  }
  const name = sanitizeIdentifier(phase.name, "phase name");
  return {
    name,
    agent: normalizePhaseAgentOverride(phase.agent, `phases.${name}.agent`),
    promptTemplate: sanitizeOptionalTemplateName(phase.promptTemplate ?? name),
    goalTemplate: sanitizeOptionalTemplateName(phase.goalTemplate ?? `${name}-goal`),
    promptTemplates: normalizeStageTemplateMap(phase.promptTemplates, `phases.${name}.promptTemplates`),
    goalTemplates: normalizeStageTemplateMap(phase.goalTemplates, `phases.${name}.goalTemplates`),
    checks: normalizedChecks,
    runWhenChecksPass: parseBoolean(phase.runWhenChecksPass, false),
    repairEarlierStages: parseBoolean(phase.repairEarlierStages, false),
    repairPhase: sanitizeOptionalIdentifier(phase.repairPhase, `phases.${name}.repairPhase`),
    runOnFirstSubsetOnly: parseBoolean(phase.runOnFirstSubsetOnly, false),
    runOnLastSubsetOnly: parseBoolean(phase.runOnLastSubsetOnly, false),
    checkpointOnRequiredChecks: parseBoolean(phase.checkpointOnRequiredChecks, false),
    checkpointOnly: parseBoolean(phase.checkpointOnly, false),
    checkpointPhase: sanitizeOptionalIdentifier(phase.checkpointPhase, `phases.${name}.checkpointPhase`),
    checkpointPhases: normalizeStagePhaseMap(phase.checkpointPhases, `phases.${name}.checkpointPhases`),
    checkpointPhaseEvery: parsePositiveInt(
      phase.checkpointPhaseEvery,
      1,
    ),
    returnPhaseOnIncompletePrimary: sanitizeOptionalIdentifier(
      phase.returnPhaseOnIncompletePrimary,
      `phases.${name}.returnPhaseOnIncompletePrimary`,
    ),
  };
}

function normalizePhaseAgentOverride(value, label) {
  if (value == null || value === "") {
    return null;
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Config ${label} must be an object`);
  }
  const provider = value.provider == null || value.provider === ""
    ? null
    : normalizeProvider(value.provider);
  const model = normalizeOptionalNonEmptyString(value.model, `${label}.model`);
  const reasoningEffort = normalizeOptionalNonEmptyString(
    value.reasoningEffort,
    `${label}.reasoningEffort`,
  );
  if (!provider && !model && !reasoningEffort) {
    throw new Error(`Config ${label} must override provider, model, or reasoningEffort`);
  }
  return { provider, model, reasoningEffort };
}

function normalizeOptionalNonEmptyString(value, label) {
  if (value == null || value === "") {
    return null;
  }
  const text = String(value).trim();
  if (!text || /[\r\n\0]/.test(text)) {
    throw new Error(`Config ${label} must be a non-empty single-line string`);
  }
  return text;
}

function validatePhaseControlTargets(phases) {
  const names = new Set(phases.map((phase) => phase.name));
  for (const phase of phases) {
    if (phase.repairPhase && names.has(phase.repairPhase)) {
      const index = phases.findIndex((candidate) => candidate.name === phase.repairPhase);
      if (index <= phases.indexOf(phase) || !phases[index].checkpointOnly ||
          !phases.slice(index + 1).some((next) => !next.checkpointOnly && next.repairEarlierStages)) {
        throw new Error(`Config phase ${phase.name} repairPhase must be a later checkpointOnly phase before verification`);
      }
    }
    for (const [field, target] of [
      ["checkpointPhase", phase.checkpointPhase],
      ["repairPhase", phase.repairPhase],
      ["returnPhaseOnIncompletePrimary", phase.returnPhaseOnIncompletePrimary],
      ...Object.entries(phase.checkpointPhases ?? {}).map(([stage, target]) => [`checkpointPhases.${stage}`, target]),
    ]) {
      if (target && !names.has(target)) {
        throw new Error(`Config phase ${phase.name} ${field} references unknown phase ${target}`);
      }
    }
  }
}

function normalizeStagePhaseMap(value, label) {
  if (value == null || value === "") {
    return {};
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Config ${label} must be an object keyed by pa stage`);
  }
  const normalized = {};
  for (const [rawStage, rawPhaseName] of Object.entries(value)) {
    const stage = normalizeOptionalStageConfig(rawStage, `${label} stage`);
    if (!stage) {
      throw new Error(`Config ${label} stage key must be a pa stage: ${rawStage}`);
    }
    const phaseName = sanitizeOptionalIdentifier(rawPhaseName, `${label}.${stage}`);
    if (phaseName) {
      normalized[stage] = phaseName;
    }
  }
  return normalized;
}

function normalizeStageTemplateMap(value, label) {
  if (value == null || value === "") {
    return {};
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Config ${label} must be an object keyed by pa stage`);
  }
  const normalized = {};
  for (const [rawStage, rawTemplateName] of Object.entries(value)) {
    const stage = normalizeOptionalStageConfig(rawStage, `${label} stage`);
    if (!stage) {
      throw new Error(`Config ${label} stage key must be a pa stage: ${rawStage}`);
    }
    const templateName = sanitizeOptionalTemplateName(rawTemplateName);
    if (templateName) {
      normalized[stage] = templateName;
    }
  }
  return normalized;
}

function normalizeOptionalStageConfig(value, label) {
  if (value == null || value === "") {
    return null;
  }
  const stage = normalizeStageName(String(value).trim());
  if (!stage) {
    throw new Error(`Config ${label} must be a pa stage: ${value}`);
  }
  return stage;
}

function sanitizeIdentifier(value, label) {
  const text = String(value ?? "").trim();
  if (!/^[A-Za-z0-9._-]+$/.test(text)) {
    throw new Error(`Config ${label} must contain only letters, numbers, dot, underscore, or hyphen`);
  }
  return text;
}

function sanitizeOptionalTemplateName(value) {
  if (value == null || value === "") {
    return null;
  }
  return sanitizeIdentifier(value, "template name");
}

function sanitizeOptionalIdentifier(value, label) {
  if (value == null || value === "") {
    return null;
  }
  return sanitizeIdentifier(value, label);
}

function normalizeCheckDependencyList(value, label) {
  if (value == null || value === "") {
    return [];
  }
  const entries = Array.isArray(value)
    ? value
    : String(value).split(/[,\s]+/);
  const dependencies = [];
  for (const entry of entries) {
    const text = String(entry).trim();
    if (!text) {
      continue;
    }
    const name = sanitizeIdentifier(text, label);
    if (!dependencies.includes(name)) {
      dependencies.push(name);
    }
  }
  return dependencies;
}

function normalizeDriverMode(value) {
  const mode = String(value ?? "").trim().toLowerCase();
  if (mode === "standard" || mode === "slice") {
    return mode;
  }
  throw new Error("Config driverMode must be `standard` or `slice`");
}

function normalizeTestSubsets(value) {
  const empty = { default: [], stages: {} };
  if (value == null || value === "") {
    return empty;
  }
  if (Array.isArray(value)) {
    return {
      default: normalizeTestSubsetList(value, "default testSubsets"),
      stages: {},
    };
  }
  if (typeof value !== "object") {
    throw new Error("Config testSubsets must be an array or object");
  }

  const normalized = { default: [], stages: {} };
  for (const [key, rawList] of Object.entries(value)) {
    const list = normalizeTestSubsetList(rawList, `testSubsets.${key}`);
    if (key === "default" || key === "*") {
      normalized.default = list;
      continue;
    }
    const stage = normalizeStageName(key);
    if (!stage) {
      throw new Error(`Config testSubsets stage key must be a pa stage or default: ${key}`);
    }
    normalized.stages[stage] = list;
  }
  return normalized;
}

function normalizeTestSubsetList(value, label) {
  if (!Array.isArray(value)) {
    throw new Error(`Config ${label} must be an array`);
  }
  return value
    .map((entry) => normalizeTestSubset(entry))
    .filter(Boolean);
}

function normalizeStageList(value, label) {
  if (value == null || value === "") {
    return [];
  }
  const entries = Array.isArray(value)
    ? value
    : String(value).split(/[,\s]+/);
  const stages = [];
  for (const entry of entries) {
    const text = String(entry).trim();
    if (!text) {
      continue;
    }
    const stage = normalizeStageName(text);
    if (!stage) {
      throw new Error(`Config ${label} must contain only pa stages: ${text}`);
    }
    if (!stages.includes(stage)) {
      stages.push(stage);
    }
  }
  return stages;
}

function normalizeProvider(value) {
  const provider = String(value ?? "").trim().toLowerCase();
  if (["codex", "agy", "antigravity", "claude", "unreal", "strands"].includes(provider)) {
    return provider;
  }
  throw new Error("Config provider must be `codex`, `agy`, `antigravity`, `claude`, `unreal`, or `strands`");
}

function normalizeSessionIsolation(value) {
  const defaults = DEFAULT_CONFIG.sessionIsolation;
  if (value == null || value === "") {
    return { ...defaults };
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return {
      ...defaults,
      enabled: parseBoolean(value, defaults.enabled),
    };
  }
  if (typeof value !== "object") {
    throw new Error("Config sessionIsolation must be a boolean or object");
  }
  return {
    enabled: parseBoolean(value.enabled, defaults.enabled),
    backend: normalizeSessionIsolationBackend(value.backend ?? defaults.backend),
    readOnlyRoot: parseBoolean(value.readOnlyRoot, defaults.readOnlyRoot),
    privateTmp: parseBoolean(value.privateTmp, defaults.privateTmp),
    bwrapPath: value.bwrapPath ? String(value.bwrapPath) : defaults.bwrapPath,
    privateWriteDir: value.privateWriteDir,
    privateWriteMaxBytes: value.privateWriteMaxBytes,
  };
}

function normalizeResourceLimits(value) {
  const defaults = DEFAULT_CONFIG.resourceLimits;
  if (value == null || value === "") {
    return { ...defaults };
  }
  if (typeof value === "boolean" || typeof value === "string") {
    return {
      ...defaults,
      enabled: parseBoolean(value, defaults.enabled),
    };
  }
  if (typeof value !== "object") {
    throw new Error("Config resourceLimits must be a boolean or object");
  }
  return {
    enabled: parseBoolean(value.enabled, defaults.enabled),
    backend: value.backend ? String(value.backend) : defaults.backend,
    memoryMax: value.memoryMax ? String(value.memoryMax) : defaults.memoryMax,
    cpuQuota: normalizeCpuQuota(value.cpuQuota ?? defaults.cpuQuota),
    memorySwapMax:
      value.memorySwapMax != null
        ? String(value.memorySwapMax)
        : defaults.memorySwapMax,
    oomGroup: parseBoolean(value.oomGroup, defaults.oomGroup),
    cleanupTimeoutSec: parsePositiveNumber(
      value.cleanupTimeoutSec,
      defaults.cleanupTimeoutSec,
    ),
  };
}

function normalizeSessionIsolationBackend(value) {
  const backend = String(value ?? "").trim().toLowerCase();
  if (backend === "bwrap") {
    return backend;
  }
  throw new Error("Config sessionIsolation.backend must be `bwrap`");
}

function normalizeEventLogScope(value) {
  const scope = String(value ?? "").trim().toLowerCase();
  if (scope === "thread" || scope === "run") {
    return scope;
  }
  throw new Error("Config eventLogScope must be `thread` or `run`");
}

function resolveOptionalPath(value) {
  if (value == null || value === "") {
    return null;
  }
  return path.resolve(process.cwd(), String(value));
}

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function shellEscape(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parsePositiveNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseOptionalPositiveInt(value, fallback = null) {
  if (value == null || value === "") {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(value, fallback) {
  if (value == null || value === "") {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseBoolean(value, fallback) {
  if (value == null || value === "") {
    return fallback;
  }
  if (typeof value === "boolean") {
    return value;
  }
  return !["0", "false", "no", "off"].includes(value.toLowerCase());
}

function parseAdditionalDirectories(value) {
  return parsePathList(value);
}

function parsePathList(value) {
  if (Array.isArray(value)) {
    return value.map((entry) => String(entry).trim()).filter(Boolean);
  }
  if (!value) {
    return [];
  }
  return value
    .split(":")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function log(message) {
  const timestamp = new Date().toISOString();
  process.stdout.write(`[${timestamp}] ${message}\n`);
}

function formatErrorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

main().catch((error) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
