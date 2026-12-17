// Handoff wording for the current-stage progress gate.
//
// The provider goal is graded from the transcript (Claude's /goal judge, Codex
// self-assessment, Antigravity's finish). Every exit criterion must therefore
// name concrete numbers and a command the agent can run inside its turn. The
// gate accepts any strict improvement, but the expected outcome is a large
// batch: a small step must explain what blocks the rest.

// A partial-progress handoff early in a turn needs a named obstacle. After the
// floor, any strict improvement is a normal handoff. One hard fix that fills
// the turn is a good handoff; a quick 1-2 test step usually is not.
export const DEFAULT_PROGRESS_PACE = Object.freeze({ minTurnMinutes: 60 });

export function normalizeProgressPace(value) {
  if (value === false || value === null) {
    return null;
  }
  const source = value && typeof value === "object" ? value : {};
  const minTurnMinutes = Number.isInteger(source.minTurnMinutes) && source.minTurnMinutes > 0
    ? source.minTurnMinutes
    : DEFAULT_PROGRESS_PACE.minTurnMinutes;
  return { minTurnMinutes };
}

export function turnElapsedMinutes(startedAt, now = Date.now()) {
  const started = Date.parse(startedAt ?? "");
  return Number.isFinite(started) && now >= started ? Math.floor((now - started) / 60_000) : null;
}

function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

// Goal and prompt lines describing the progress gate with turn-start numbers.
export function describeProgressCondition({
  checkName,
  stage,
  mode = "improve",
  baseline = null,
  stageCommand = null,
  minTurnMinutes = null,
}) {
  const label = stage ?? "the current PA";
  if (!baseline || !Number.isInteger(baseline.knownFailed) || !Number.isInteger(baseline.total)) {
    return [
      `- ${checkName} [no turn-start count]: ${label} must pass fully or end with fewer failures than it had ` +
        "at turn start, without losing tests; earlier PAs must pass.",
    ];
  }
  const failed = baseline.knownFailed;
  const total = baseline.total;
  const counts = baseline.exact
    ? `${failed} of ${total} ${label} tests failing`
    : `at least ${failed} of ${total} ${label} tests failing, ${baseline.unknown} unrun`;
  const lines = [];
  if (mode === "preserve") {
    lines.push(
      `- ${checkName} [turn start: ${counts}]: at handoff ${label} has at most ${plural(failed, "failure")} ` +
        `with all ${total} tests still counted, and earlier PAs pass. Additional passing tests cannot ` +
        "offset new failures.",
    );
  } else {
    lines.push(
      `- ${checkName} [turn start: ${counts}]: partial progress satisfies this check. At handoff ${label} ` +
        `has fewer than ${plural(failed, "failure")} with all ${total} tests still counted, and earlier PAs pass. ` +
        "Adding passing tests while retaining every existing failure does not count as checkpoint progress.",
    );
    if (minTurnMinutes) {
      lines.push(
        `  Pace: keep fixing while the same analysis yields more passing tests. Before ${minTurnMinutes} ` +
          "minutes of work in this turn, a partial handoff must name, in the stage notes, the obstacle that " +
          "blocks the remaining failures; otherwise continue with the next failure. One hard fix that takes " +
          "the turn is a good handoff. Context or session length is not an obstacle; Ralph compacts and continues.",
      );
    }
  }
  if (stageCommand) {
    lines.push(
      `  \`${stageCommand}\` exits non-zero until ${label} fully passes. That is expected and does not ` +
        "block a progress handoff.",
    );
  }
  return lines;
}

export function describeGateCommand(gateCommand) {
  return gateCommand
    ? [
      `- Handoff gate: run \`${gateCommand}\` before completing the goal. It reruns these checks ` +
        "against the turn-start baseline and prints Ralph's handoff verdict.",
    ]
    : [];
}

function countText(snapshot) {
  if (!snapshot) {
    return "unknown";
  }
  const failing = snapshot.exact ? `${snapshot.knownFailed} failing` :
    `at least ${snapshot.knownFailed} failing, ${snapshot.unknown} unrun`;
  return `${snapshot.passed}/${snapshot.total} passing (${failing})`;
}

// Report printed by `ralph.js gate`, inside the provider turn.
export function formatGateReport({
  runName,
  phase,
  stage,
  turnNumber = null,
  checks = [],
  allRequiredPassed = false,
  storageBlocked = null,
  progress = null,
  progressMode = null,
  minTurnMinutes = null,
  elapsedMinutes = null,
  logDir = null,
}) {
  const lines = [
    `Ralph handoff gate: ${runName ?? "run"}, phase ${phase ?? "unknown"}, ${stage ?? "no stage"}` +
      (turnNumber != null ? `, turn ${turnNumber}` : ""),
  ];
  if (progress) {
    lines.push(`Turn start: ${stage} ${countText(progress.baseline)}`);
    lines.push(`Now:        ${stage} ${countText(progress.current)}`);
  }
  lines.push("Checks:");
  for (const check of checks) {
    const state = check.storageBlocked ? "blocked" : check.skipped ? "skipped" : check.passed ? "pass" : "FAIL";
    const role = check.required ? "required" : "optional";
    const exit = check.exitCode == null ? "" : `, exit ${check.exitCode}`;
    lines.push(`  ${check.name}: ${state} (${role}${exit})`);
  }
  if (elapsedMinutes != null) {
    lines.push(`Turn time: ${elapsedMinutes} min` + (minTurnMinutes ? ` (pace floor ${minTurnMinutes} min)` : ""));
  }
  if (logDir) {
    lines.push(`Logs: ${logDir}`);
  }

  if (storageBlocked) {
    lines.push(`VERDICT: NOT GRADED. ${storageBlocked}. Free space and rerun the gate.`);
    return lines.join("\n");
  }
  if (!allRequiredPassed) {
    const failed = checks.filter((check) => check.required && !check.passed).map((check) => check.name);
    lines.push(`VERDICT: NOT READY. Required checks not passing: ${failed.join(", ") || "unknown"}.`);
    return lines.join("\n");
  }
  if (!progress || progressMode !== "improve" || progress.current?.complete) {
    lines.push(progress?.current?.complete
      ? `VERDICT: READY. ${stage} passes completely.`
      : "VERDICT: READY. All required checks pass.");
    return lines.join("\n");
  }

  const fixed = progress.baseline.knownFailed - progress.current.knownFailed;
  const remaining = progress.current.knownFailed;
  lines.push(`Progress: ${plural(fixed, "failure")} cleared this turn; ${remaining} remaining.`);
  if (minTurnMinutes && elapsedMinutes != null && elapsedMinutes < minTurnMinutes) {
    lines.push(
      `VERDICT: MINIMUM MET, EARLY (${elapsedMinutes} of ${minTurnMinutes} min). Continue with the next ` +
        "failure. Hand off now only if the stage notes name the obstacle that blocks the remaining failures.",
    );
  } else {
    lines.push(
      `VERDICT: READY FOR A PROGRESS HANDOFF. Keep going while the same analysis yields fixes; hand off when ` +
        `the remaining ${plural(remaining, "failure")} need a different capability or a concrete obstacle, ` +
        "recorded in the stage notes.",
    );
  }
  return lines.join("\n");
}
