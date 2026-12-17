import assert from "node:assert/strict";
import test from "node:test";
import {
  describeGateCommand,
  describeProgressCondition,
  formatGateReport,
  normalizeProgressPace,
  turnElapsedMinutes,
} from "../progress-gate.js";

const baseline = { passed: 24, total: 78, knownFailed: 54, unknown: 0, exact: true, complete: false };

test("pace configuration falls back to an hour and can be disabled", () => {
  assert.deepEqual(normalizeProgressPace(undefined), { minTurnMinutes: 60 });
  assert.deepEqual(normalizeProgressPace({ minTurnMinutes: 0 }), { minTurnMinutes: 60 });
  assert.deepEqual(normalizeProgressPace({ minTurnMinutes: 30 }), { minTurnMinutes: 30 });
  assert.equal(normalizeProgressPace(false), null);
});

test("turn time is measured from the recorded turn start", () => {
  const now = Date.parse("2026-12-17T10:30:00Z");
  assert.equal(turnElapsedMinutes("2026-12-17T10:00:30Z", now), 29);
  assert.equal(turnElapsedMinutes(null, now), null);
  assert.equal(turnElapsedMinutes("2026-12-17T11:00:00Z", now), null);
});

test("progress condition states turn-start numbers, partial handoff and the expected stage exit", () => {
  const text = describeProgressCondition({
    checkName: "stageProgress",
    stage: "pa42",
    baseline,
    stageCommand: "python3 rustgm-check.py progress pa42",
    minTurnMinutes: 60,
  }).join("\n");
  assert.match(text, /\[turn start: 54 of 78 pa42 tests failing\]/);
  assert.match(text, /partial progress satisfies this check/);
  assert.match(text, /fewer than 54 failures with all 78 tests still counted/);
  assert.match(text, /Before 60 minutes of work in this turn, a partial handoff must name/);
  assert.match(text, /One hard fix that takes the turn is a good handoff/);
  assert.doesNotMatch(text, /Batch target|at least \d+ of/);
  assert.match(text, /Context or session length is not an obstacle/);
  assert.match(text, /exits non-zero until pa42 fully passes/);
  assert.doesNotMatch(text, /BLOCKER/);
});

test("preserve mode has no pace requirement and forbids new failures", () => {
  const text = describeProgressCondition({
    checkName: "stageProgressPreserved", stage: "pa42", mode: "preserve", baseline, minTurnMinutes: 60,
  }).join("\n");
  assert.match(text, /at most 54 failures/);
  assert.doesNotMatch(text, /Pace/);
});

test("gate command line is offered to the agent", () => {
  assert.deepEqual(describeGateCommand(null), []);
  assert.match(describeGateCommand("RALPH_CONFIG=/x node ralph.js gate")[0], /run `RALPH_CONFIG=\/x node ralph\.js gate`/);
});

function report(currentFailed, extra = {}) {
  return formatGateReport({
    runName: "v1opus",
    phase: "implement",
    stage: "pa42",
    turnNumber: 243,
    checks: [
      { name: "priorChecks", required: true, passed: true, exitCode: 0 },
      { name: "stageTests", required: false, passed: false, exitCode: 1 },
      { name: "stageProgress", required: true, passed: true, exitCode: 0 },
    ],
    allRequiredPassed: true,
    progress: {
      baseline,
      current: { ...baseline, passed: 78 - currentFailed, knownFailed: currentFailed },
    },
    progressMode: "improve",
    minTurnMinutes: 60,
    elapsedMinutes: 25,
    ...extra,
  });
}

test("an early partial handoff is asked to continue", () => {
  const text = report(52);
  assert.match(text, /Turn start: pa42 24\/78 passing \(54 failing\)/);
  assert.match(text, /Now:        pa42 26\/78 passing \(52 failing\)/);
  assert.match(text, /Turn time: 25 min \(pace floor 60 min\)/);
  assert.match(text, /2 failures cleared this turn; 52 remaining/);
  assert.match(text, /MINIMUM MET, EARLY \(25 of 60 min\)\. Continue/);
  assert.doesNotMatch(text, /READY FOR A PROGRESS HANDOFF/);
});

test("after the pace floor even a single hard fix is ready for handoff", () => {
  const text = report(53, { elapsedMinutes: 95 });
  assert.match(text, /1 failure cleared this turn; 53 remaining/);
  assert.match(text, /READY FOR A PROGRESS HANDOFF\. Keep going/);
});

test("a disabled pace never reports an early handoff", () => {
  assert.match(report(52, { minTurnMinutes: null }), /READY FOR A PROGRESS HANDOFF/);
});

test("gate reports failing required checks and storage refusals", () => {
  const failing = formatGateReport({
    runName: "v1sol", phase: "implement", stage: "pa43",
    checks: [{ name: "priorChecks", required: true, passed: false, exitCode: 1 }],
    allRequiredPassed: false,
  });
  assert.match(failing, /VERDICT: NOT READY\. Required checks not passing: priorChecks/);
  const blocked = formatGateReport({
    runName: "v1sol", phase: "implement", stage: "pa43", checks: [], allRequiredPassed: false,
    storageBlocked: "RustGM storage blocked pa43/full: 12.0 GiB free, 40.0 GiB required",
  });
  assert.match(blocked, /VERDICT: NOT GRADED/);
});

test("complete stage is ready without batch wording", () => {
  const text = report(0, { progress: { baseline, current: { ...baseline, passed: 78, knownFailed: 0, complete: true } } });
  assert.match(text, /VERDICT: READY\. pa42 passes completely/);
});
