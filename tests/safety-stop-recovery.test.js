import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AgyEventConverter } from "../agy-events.js";
import { isCodexProviderInterruption } from "../codex-provider-recovery.js";
import { isSafetyStop } from "../provider-safety-stop.js";

// Hang guard for a full Ralph run. The suite starts dozens of these at once,
// so keep it far above the few seconds a run takes on an idle machine.
const RALPH_RUN_TIMEOUT_MS = 120_000;

function initFixtureRepo(root) {
  const workdir = path.join(root, "work");
  const remote = path.join(root, "remote.git");
  return (async () => {
    await fs.mkdir(path.join(workdir, "pa1"), { recursive: true });
    await fs.writeFile(path.join(workdir, "pa1", "README.md"), "fixture\n");
    for (const args of [
      ["init", "-q"],
      ["config", "user.email", "test@example.invalid"],
      ["config", "user.name", "Test"],
      ["add", "."],
      ["commit", "-qm", "fixture"],
    ]) {
      execFileSync("git", args, { cwd: workdir });
    }
    execFileSync("git", ["init", "--bare", "-q", remote]);
    execFileSync("git", ["remote", "add", "origin", remote], { cwd: workdir });
    execFileSync("git", ["push", "-qu", "origin", "HEAD"], { cwd: workdir });
    return workdir;
  })();
}

test("isSafetyStop classifies safety, policy, and flagging errors generically across providers", () => {
  for (const positive of [
    { codexErrorInfo: "cyberPolicy" },
    { codex_error_info: "cyber_policy" },
    { codexErrorInfo: "safetyPolicy" },
    { codexErrorInfo: "content_policy" },
    { codexErrorInfo: "usagePolicy" },
    { codexErrorInfo: "policyViolation" },
    { codexErrorInfo: "moderation" },
    { codexErrorInfo: { cyberPolicy: { reason: "flagged" } } },
    { code: "SAFETY" },
    { code: "PROHIBITED_CONTENT" },
    { finishReason: "SAFETY" },
    { stopReason: "refusal" },
    { error: { code: "MODEL_ARMOR", message: "request rejected" } },
    { message: "request timed out", additionalDetails: "This content was flagged for possible safety risk." },
    "This content was flagged for possible cybersecurity risk.",
    "Codex exec exited with code 1: This content was flagged for possible harm.",
    "Your request was flagged as potentially violating our Usage Policy.",
    "API Error: 400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"Output blocked by content filtering policy\"}}",
    "Invalid prompt: we've limited access to this content for safety reasons.",
    "This content may violate our usage policies.",
    "agy: SAFETY",
    "agy: Response blocked due to PROHIBITED_CONTENT",
    "Response blocked by HARM_CATEGORY_DANGEROUS_CONTENT",
    "Request blocked by Model Armor",
    "Your work was flagged by our safety system.",
  ]) {
    assert.equal(isSafetyStop(positive), true, `expected safety stop for ${JSON.stringify(positive)}`);
  }

  for (const negative of [
    null,
    undefined,
    "",
    "Compiler test mentions cybersecurity risk.",
    "401 Unauthorized: invalid API key",
    "request timed out",
    "Selected model is at capacity. Please try a different model.",
    "You've hit your usage limit. Try again at 3pm.",
    "unknown approval_policy value",
    "Codex task ended while loop goal status was blocked; refusing to advance the phase.",
    "agy denied these actions in headless mode: Bash",
    "Permission denied",
    "Command exited with code 1: test_safety failed",
    { codexErrorInfo: "unauthorized", message: "Invalid token" },
    { codexErrorInfo: "usageLimitExceeded", message: "Quota reached" },
  ]) {
    assert.equal(isSafetyStop(negative), false, `unexpected safety stop for ${JSON.stringify(negative)}`);
  }

  assert.equal(isCodexProviderInterruption({ codexErrorInfo: "contentPolicy", message: "request timed out" }), false);
});

test("AgyEventConverter preserves result safety errors even when agy exits non-zero", () => {
  const converter = new AgyEventConverter("gemini-4-neon");
  converter.convert({ event: "init", conversation_id: "conv-1", init: { model: "gemini-4-neon" } });
  converter.convert({
    event: "result",
    result: {
      conversation_id: "conv-1",
      status: "ERROR",
      error: { code: "SAFETY", message: "Response blocked by safety filter" },
      usage: { input_tokens: 10, output_tokens: 2 },
    },
  });
  const [terminal] = converter.finish("agy exited 1");
  assert.equal(terminal.type, "turn.failed");
  assert.match(terminal.error.message, /Response blocked by safety filter/);
  assert.match(terminal.error.message, /agy exited 1/);
  assert.equal(terminal.error.code, "SAFETY");
  assert.equal(isSafetyStop(terminal.error), true);
});

test("Claude safety stops (content filter and refusal) each start a fresh turn", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ralph-claude-safety-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workdir = await initFixtureRepo(root);
  const stateBaseDir = path.join(root, "state");
  const stateDir = path.join(stateBaseDir, "claude-safety-fake-claude-high");
  const trace = path.join(root, "trace.jsonl");
  const fakeClaude = path.join(root, "claude.cjs");
  const configPath = path.join(root, "config.json");

  await fs.writeFile(fakeClaude, `#!/usr/bin/env node
const fs = require("node:fs");
const trace = ${JSON.stringify(trace)};
(async () => {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const count = fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").trim().split("\\n").length : 0;
  const sessionId = "claude-session-" + (count + 1);
  fs.appendFileSync(trace, JSON.stringify({ args: process.argv.slice(2), input, sessionId }) + "\\n");
  const emit = (event) => console.log(JSON.stringify(event));
  emit({ type: "system", subtype: "init", session_id: sessionId });
  if (count === 0) {
    emit({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      session_id: sessionId,
      result: 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Output blocked by content filtering policy"}}',
    });
    return;
  }
  if (count === 1) {
    emit({
      type: "assistant",
      session_id: sessionId,
      message: { id: "msg-refusal", model: "fake-claude", stop_reason: "refusal", content: [{ type: "text", text: "Cannot assist." }] },
    });
    emit({
      type: "result",
      subtype: "success",
      is_error: false,
      stop_reason: "refusal",
      session_id: sessionId,
      result: "Cannot assist.",
    });
    return;
  }
  emit({
    type: "assistant",
    session_id: sessionId,
    message: { id: "msg-ok", model: "fake-claude", stop_reason: "end_turn", content: [{ type: "text", text: "Audit finished." }] },
  });
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sessionId,
    result: "Audit finished.",
    usage: { input_tokens: 100, output_tokens: 20 },
  });
})();
`, { mode: 0o755 });

  await fs.writeFile(configPath, JSON.stringify({
    name: "claude-safety",
    provider: "claude",
    model: "fake-claude",
    reasoningEffort: "high",
    workdir,
    useExistingWorkdir: true,
    stateBaseDir,
    claudePath: fakeClaude,
    loopGoalsEnabled: false,
    freshThreadPerTurn: false,
    eventLogScope: "run",
    maxTurns: 4,
    initialStage: "pa1",
    resourceLimits: false,
    sessionIsolation: false,
    checks: { verify: { command: "echo '===== ALL TESTS PASSED SUCCESSFULLY! (1/1) ====='", required: true } },
    phases: [{ name: "audit", runWhenChecksPass: true, checks: ["verify"] }],
  }));

  const run = spawnSync(process.execPath, [path.resolve("ralph.js")], {
    cwd: path.resolve("."),
    encoding: "utf8",
    timeout: RALPH_RUN_TIMEOUT_MS,
    env: { ...process.env, RALPH_CONFIG: configPath, RALPH_RESOURCE_LIMITS: "0", RALPH_SESSION_ISOLATION: "0" },
  });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);

  const invocations = (await fs.readFile(trace, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(invocations.length, 3);
  for (const invocation of invocations) {
    assert.ok(!invocation.args.includes("--resume"), "safety stop recovery must start a fresh Claude session");
    assert.doesNotMatch(invocation.input, /cybersecurity|safety stop/);
  }
  const events = (await fs.readFile(path.join(stateDir, "events", "run.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(events.filter((e) => e.eventType === "ralph.prompt").map((e) => e.turnNumber), [1, 2, 3]);
  const failed = events.filter((e) => e.eventType === "ralph.turn-failed");
  assert.deepEqual(failed.map((e) => e.turnNumber), [1, 2]);
  assert.ok(failed.every((e) => e.event.error.kind === "safety_stop"));
  const recoveries = events.filter((e) => e.eventType === "ralph.agent-recovery");
  assert.deepEqual(recoveries.map((e) => [e.turnNumber, e.event.attempt, e.event.reason]), [
    [1, 1, "safety_stop_recovery"],
    [2, 2, "safety_stop_recovery"],
  ]);
  const state = JSON.parse(await fs.readFile(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(state.turnsCompleted, 3);
  assert.equal(state.threadId, "claude-session-3");
});

test("Antigravity CLI (agy) safety stop starts a fresh conversation on a new turn", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ralph-agy-safety-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workdir = await initFixtureRepo(root);
  const stateBaseDir = path.join(root, "state");
  const stateDir = path.join(stateBaseDir, "agy-safety-gemini-4-neon-high");
  const trace = path.join(root, "trace.jsonl");
  const fakeAgy = path.join(root, "agy.cjs");
  const configPath = path.join(root, "config.json");

  await fs.writeFile(fakeAgy, `#!/usr/bin/env node
const fs = require("node:fs");
const trace = ${JSON.stringify(trace)};
(async () => {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const count = fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").trim().split("\\n").length : 0;
  const conversationId = "agy-conv-" + (count + 1);
  fs.appendFileSync(trace, JSON.stringify({ args: process.argv.slice(2), input, conversationId }) + "\\n");
  const emit = (record) => console.log(JSON.stringify(record));
  emit({ event: "init", conversation_id: conversationId, init: { model: "gemini-4-neon" } });
  if (count === 0) {
    emit({
      event: "result",
      result: {
        conversation_id: conversationId,
        status: "ERROR",
        error: { code: "SAFETY", message: "Response blocked by safety filter" },
        usage: { input_tokens: 40, output_tokens: 5 },
      },
    });
    process.exitCode = 1;
    return;
  }
  emit({
    event: "result",
    result: {
      conversation_id: conversationId,
      status: "SUCCESS",
      response: "Completed audit.\\n<!-- GOAL_COMPLETE -->\\n",
      usage: { input_tokens: 60, output_tokens: 15 },
    },
  });
})();
`, { mode: 0o755 });

  await fs.writeFile(configPath, JSON.stringify({
    name: "agy-safety",
    provider: "agy",
    model: "gemini-4-neon",
    reasoningEffort: "high",
    workdir,
    useExistingWorkdir: true,
    stateBaseDir,
    agyPath: fakeAgy,
    loopGoalsEnabled: true,
    freshThreadPerTurn: false,
    eventLogScope: "run",
    maxTurns: 3,
    initialStage: "pa1",
    resourceLimits: false,
    sessionIsolation: false,
    checks: { verify: { command: "echo '===== ALL TESTS PASSED SUCCESSFULLY! (1/1) ====='", required: true } },
    phases: [{ name: "audit", runWhenChecksPass: true, checks: ["verify"] }],
  }));

  const run = spawnSync(process.execPath, [path.resolve("ralph.js")], {
    cwd: path.resolve("."),
    encoding: "utf8",
    timeout: RALPH_RUN_TIMEOUT_MS,
    env: { ...process.env, RALPH_CONFIG: configPath, RALPH_RESOURCE_LIMITS: "0", RALPH_SESSION_ISOLATION: "0" },
  });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);

  const invocations = (await fs.readFile(trace, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(invocations.length, 2);
  assert.ok(!invocations[1].args.includes("--conversation"), "safety stop recovery must start a fresh agy conversation");
  assert.doesNotMatch(invocations[1].input, /cybersecurity|safety stop/);
  const events = (await fs.readFile(path.join(stateDir, "events", "run.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(events.filter((e) => e.eventType === "ralph.prompt").map((e) => e.turnNumber), [1, 2]);
  const failed = events.filter((e) => e.eventType === "ralph.turn-failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0].turnNumber, 1);
  assert.equal(failed[0].event.error.kind, "safety_stop");
  assert.equal(events.filter((e) => e.event?.reason === "safety_stop_recovery").length, 1);
  const state = JSON.parse(await fs.readFile(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(state.turnsCompleted, 2);
  assert.equal(state.threadId, "agy-conv-2");
});

test("an interrupted verification reuses its failure only for an unchanged clean checkout", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ralph-failed-verify-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workdir = await initFixtureRepo(root);
  const stateBaseDir = path.join(root, "state");
  const config = path.join(root, "config.json");
  const provider = path.join(root, "provider");
  const check = path.join(root, "check");
  await fs.writeFile(check, `#!/bin/bash
set -eu
echo checked >> "${root}/checks"
echo '===== pa1 ====='
if test -f pa1/done; then
  echo '===== ALL TESTS PASSED SUCCESSFULLY! (4/4) ====='
  exit 0
fi
score=1
test ! -f pa1/committed || score=2
test ! -f pa1/untracked || score=3
echo "pa1/self-hosting: ERROR: stage 1 failed"
echo "===== TEST SUMMARY: $score / 4 TESTS PASSED ====="
exit 1
`, { mode: 0o755 });
  await fs.writeFile(provider, `#!/bin/bash
set -eu
cd "${workdir}"
echo turn >> "${root}/turns"
n=$(wc -l < "${root}/turns")
cat > "${root}/prompt-$n"
echo '{"type":"thread.started","thread_id":"11111111-1111-4111-8111-11111111111'$n'"}'
echo '{"type":"turn.started"}'
case $n in
  1) ;; # Interrupted before editing.
  2) touch pa1/committed; git add pa1/committed; git commit -qm partial ;;
  3) touch pa1/untracked ;;
  4) touch pa1/done; git add pa1; git commit -qm finish
     echo '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":1}}'
     exit 0 ;;
esac
echo '{"type":"turn.failed","error":{"message":"Blocked","codex_error_info":"content_policy"}}'
`, { mode: 0o755 });
  await fs.writeFile(config, JSON.stringify({
    name: "failed-verify", provider: "codex", model: "fake", reasoningEffort: "high",
    workdir, useExistingWorkdir: true, stateBaseDir, codexPath: provider, loopGoalsEnabled: false,
    assignmentLayout: "rustgm", eventLogScope: "run", maxTurns: 4, initialStage: "pa1",
    resourceLimits: false, sessionIsolation: false,
    checks: { tests: { command: check, kind: "test", primary: true, required: true } },
    phases: [{ name: "verify", checks: ["tests"] }],
  }));
  const run = spawnSync(process.execPath, [path.resolve("ralph.js")], {
    encoding: "utf8", timeout: RALPH_RUN_TIMEOUT_MS,
    env: { ...process.env, RALPH_CONFIG: config, CODEX_HOME: path.join(root, "codex") },
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal((await fs.readFile(path.join(root, "checks"), "utf8")).trim().split("\n").length, 4);
  for (const [turn, passed] of [[2, 1], [3, 2], [4, 3]]) {
    assert.match(await fs.readFile(path.join(root, "prompt-" + turn), "utf8"), new RegExp(passed + "/4 tests passing"));
  }
  const log = path.join(stateBaseDir, "failed-verify-fake-high", "events", "run.jsonl");
  const events = (await fs.readFile(log, "utf8")).trim().split("\n").map(JSON.parse);
  const reused = events.filter(e => e.event?.action === "checks-reused");
  assert.deepEqual(reused.map(e => e.turnNumber), [2]);
  assert.equal(reused[0].event.phaseStatus.primaryCheck.reuseReason, "interrupted-turn");
  assert.equal(reused[0].event.phaseStatus.allRequiredPassed, false);
});

test("consecutive safety stops preserve uncommitted checkpoint progress and honor safetyStopRecoveryMax", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ralph-checkpoint-safety-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workdir = await initFixtureRepo(root);
  const stateBaseDir = path.join(root, "state");
  const stateDir = path.join(stateBaseDir, "checkpoint-safety-fake-high");
  const trace = path.join(root, "trace.jsonl");
  const stageCheck = path.join(root, "stage-check.sh");
  const fakeCodex = path.join(root, "codex.cjs");
  const configPath = path.join(root, "config.json");

  await fs.writeFile(
    stageCheck,
    `#!/bin/sh
if test -f '${path.join(workdir, "pa1", "done.txt")}'; then
  echo '===== pa1 ====='
  echo '===== ALL TESTS PASSED SUCCESSFULLY! (3/3) ====='
  exit 0
fi
if test -f '${path.join(workdir, "pa1", "progress.txt")}'; then
  echo '===== pa1 ====='
  echo 'pa1/tests/incomplete.t: ERROR: still 1 left'
  echo '===== TEST SUMMARY: 2 / 3 TESTS PASSED ====='
  exit 1
fi
echo '===== pa1 ====='
echo 'pa1/tests/incomplete.t: ERROR: 2 left'
echo '===== TEST SUMMARY: 1 / 3 TESTS PASSED ====='
exit 1
`,
    { mode: 0o755 },
  );

  await fs.writeFile(fakeCodex, `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const trace = ${JSON.stringify(trace)};
const workdir = ${JSON.stringify(workdir)};
(async () => {
  let prompt = "";
  for await (const chunk of process.stdin) prompt += chunk;
  const count = fs.existsSync(trace) ? fs.readFileSync(trace, "utf8").trim().split("\\n").length : 0;
  const threadId = "11111111-1111-4111-8111-11111111111" + (count + 1);
  fs.appendFileSync(trace, JSON.stringify({ args: process.argv.slice(2), prompt, threadId }) + "\\n");
  const emit = (event) => console.log(JSON.stringify(event));
  emit({ type: "thread.started", thread_id: threadId });
  emit({ type: "turn.started" });
  if (count === 0) {
    fs.writeFileSync(path.join(workdir, "pa1", "progress.txt"), "partial progress\\n");
    emit({ type: "error", message: "This content was flagged for possible harm." });
    return;
  }
  if (count === 1) {
    emit({ type: "turn.failed", error: { message: "Blocked", codex_error_info: "content_policy" } });
    return;
  }
  if (count === 2) {
    for (const args of [["add", "pa1/progress.txt"], ["commit", "-qm", "checkpoint 2/3"]]) {
      execFileSync("git", args, { cwd: workdir });
    }
    emit({ type: "item.completed", item: { id: "reply", type: "agent_message", text: "Committed 2/3 checkpoint." } });
    emit({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } });
    return;
  }
  fs.writeFileSync(path.join(workdir, "pa1", "done.txt"), "done\\n");
  for (const args of [["add", "pa1/done.txt"], ["commit", "-qm", "finish pa1"]]) {
    execFileSync("git", args, { cwd: workdir });
  }
  emit({ type: "item.completed", item: { id: "reply", type: "agent_message", text: "Finished pa1." } });
  emit({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } });
})();
`, { mode: 0o755 });

  await fs.writeFile(configPath, JSON.stringify({
    name: "checkpoint-safety",
    provider: "codex",
    model: "fake",
    reasoningEffort: "high",
    workdir,
    useExistingWorkdir: true,
    stateBaseDir,
    codexPath: fakeCodex,
    loopGoalsEnabled: false,
    freshThreadPerTurn: false,
    eventLogScope: "run",
    maxTurns: 5,
    initialStage: "pa1",
    resourceLimits: false,
    sessionIsolation: false,
    checks: {
      priorThroughTests: { command: "echo 'prior pass'", required: true },
      stageTests: { command: stageCheck, targetStage: "pa1", kind: "test", primary: true, required: false },
      stageProgress: {
        command: "ralph:current-stage-progress stageTests {{testStage}}",
        required: true,
        dependsOn: ["priorThroughTests"],
      },
      stageProgressPreserved: {
        command: "ralph:current-stage-progress stageTests {{testStage}} mode=preserve",
        required: true,
        dependsOn: ["priorThroughTests"],
      },
    },
    phases: [
      {
        name: "implement",
        checkpointOnRequiredChecks: true,
        checkpointPhase: "checkpointAudit",
        checkpointPhaseEvery: 1,
        checks: ["priorThroughTests", "stageTests", "stageProgress"],
      },
      {
        name: "checkpointAudit",
        checkpointOnly: true,
        runWhenChecksPass: true,
        returnPhaseOnIncompletePrimary: "implement",
        checks: ["priorThroughTests", "stageTests", "stageProgressPreserved"],
      },
    ],
  }));

  // First verify RALPH_SAFETY_STOP_RECOVERY_MAX=1 halts on the 2nd consecutive safety stop.
  const capped = spawnSync(process.execPath, [path.resolve("ralph.js")], {
    cwd: path.resolve("."),
    encoding: "utf8",
    timeout: RALPH_RUN_TIMEOUT_MS,
    env: {
      ...process.env,
      RALPH_CONFIG: configPath,
      CODEX_HOME: path.join(root, "codex"),
      RALPH_RESOURCE_LIMITS: "0",
      RALPH_SESSION_ISOLATION: "0",
      RALPH_SAFETY_STOP_RECOVERY_MAX: "1",
    },
  });
  assert.equal(capped.status, 1, `${capped.stdout}\n${capped.stderr}`);
  assert.match(capped.stderr, /reached safetyStopRecoveryMax=1/);

  // Reset state/trace/progress and run with default unlimited consecutive recoveries.
  await fs.rm(stateDir, { recursive: true, force: true });
  await fs.rm(trace, { force: true });
  await fs.rm(path.join(workdir, "pa1", "progress.txt"), { force: true });

  const run = spawnSync(process.execPath, [path.resolve("ralph.js")], {
    cwd: path.resolve("."),
    encoding: "utf8",
    timeout: RALPH_RUN_TIMEOUT_MS,
    env: {
      ...process.env,
      RALPH_CONFIG: configPath,
      CODEX_HOME: path.join(root, "codex"),
      RALPH_RESOURCE_LIMITS: "0",
      RALPH_SESSION_ISOLATION: "0",
    },
  });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);

  const invocations = (await fs.readFile(trace, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(invocations.length, 4);
  // Turn 2 and Turn 3 must see fresh 2/3 test checks and stay normal implement turns (not cleanup-only).
  assert.match(invocations[1].prompt, /2\/3 tests passing/);
  assert.match(invocations[1].prompt, /Pending checkpoint: 2\/3 passing from baseline 1\/3/);
  assert.doesNotMatch(invocations[1].prompt, /Clean up `implement`/);
  assert.match(invocations[2].prompt, /2\/3 tests passing/);
  assert.doesNotMatch(invocations[2].prompt, /Clean up `implement`/);
  // Turn 4 enters checkpointAudit after Turn 3 commits the preserved 2/3 checkpoint!
  const events = (await fs.readFile(path.join(stateDir, "events", "run.jsonl"), "utf8")).trim().split("\n").map(JSON.parse);
  const turnStarts = events.filter((e) => e.eventType === "ralph.phase-status" && e.event?.action === "turn-start");
  assert.deepEqual(
    turnStarts.map((e) => [e.turnNumber, e.event.phaseStatus.phase]),
    [[1, "implement"], [2, "implement"], [3, "implement"], [4, "checkpointAudit"]],
  );
  const state = JSON.parse(await fs.readFile(path.join(stateDir, "state.json"), "utf8"));
  assert.equal(state.turnsCompleted, 4);
});
