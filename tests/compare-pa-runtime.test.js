import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const execFileAsync = promisify(execFile);
const SCRIPT = path.resolve("scripts/compare-pa-costs.js");

test("V5 comparison totals include PA35 in the default native display", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ralph-v5-comparison-"));
  const workDir = path.join(directory, "work");
  const ralphDir = path.join(workDir, ".ralph");
  const codexDir = path.join(directory, "codex");
  const claudeDir = path.join(directory, "claude");
  const eventsDir = path.join(ralphDir, "v5sol-gpt-6.1-sol-high", "events");
  for (const dir of [eventsDir, codexDir, claudeDir]) await mkdir(dir, { recursive: true });
  const record = (recordedAt, eventType, event) => ({
    recordedAt, threadId: "v5-thread", turnNumber: 1, eventType,
    event: { type: eventType, ...event },
  });
  const events = [
    record("2026-10-11T00:00:00Z", "ralph.phase-status", {
      action: "turn-start", phaseStatus: { stage: "pa35", phase: "implement", allRequiredPassed: false },
    }),
    record("2026-10-11T00:00:00Z", "ralph.prompt", { prompt: "Implement pa35" }),
    record("2026-10-11T00:10:00Z", "turn.completed", {
      usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 100, total_tokens: 1100 },
    }),
  ];
  try {
    await writeFile(path.join(workDir, "v5sol.config.json"), JSON.stringify({ assignmentLayout: "v5" }));
    await writeFile(path.join(eventsDir, "run.jsonl"), events.map(event => JSON.stringify(event)).join("\n") + "\n");
    const { stdout } = await execFileAsync(process.execPath, [
      SCRIPT, "--format", "json", "--through", "pa40", "--work-dir", workDir,
      "--ralph-dir", ralphDir, "--codex-dir", codexDir, "--claude-dir", claudeDir, "v5sol-gpt-6.1-sol-high",
    ]);
    const comparison = JSON.parse(stdout);
    const stage = comparison.rows.find(row => row.pa === "pa35").runs[0];
    assert.equal(comparison.runs[0].layout.id, "v5");
    assert.equal(comparison.displayLayout, "v5");
    assert.equal(stage.durationMs, 600000);
    assert(stage.cost > 0);
    assert.equal(comparison.runs[0].total.cost, stage.cost);
    assert.equal(comparison.runs[0].total.activeDurationMs, stage.activeDurationMs);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("PA comparison includes subagent time and mixed-model cost", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ralph-runtime-test-"));
  const codexDir = path.join(directory, "codex", "sessions");
  const claudeDir = path.join(directory, "claude");
  const eventPath = path.join(directory, "run-gpt-5.6-sol.jsonl");
  await mkdir(codexDir, { recursive: true });
  await mkdir(claudeDir, { recursive: true });

  const record = (recordedAt, eventType, event) => ({
    recordedAt,
    threadId: "root-thread",
    turnNumber: 1,
    eventType,
    event: { type: eventType, ...event },
  });
  const events = [
    record("2026-08-22T00:00:00.000Z", "ralph.phase-status", {
      action: "turn-start",
      phaseStatus: { stage: "pa1", phase: "implement", allRequiredPassed: false },
    }),
    record("2026-08-22T00:00:00.000Z", "ralph.prompt", { prompt: "Implement pa1" }),
    record("2026-08-22T00:01:00.000Z", "item.started", {
      item: { id: "child-1", type: "subagent", provider: "claude", status: "running" },
    }),
    record("2026-08-22T00:05:00.000Z", "item.completed", {
      item: {
        id: "child-1",
        type: "subagent",
        provider: "claude",
        status: "completed",
        duration_ms: 4 * 60 * 1000,
        model: "gpt-5.6-luna",
        usage: {
          input_tokens: 2000,
          cached_input_tokens: 1000,
          output_tokens: 200,
          reasoning_output_tokens: 100,
          total_tokens: 2200,
        },
      },
    }),
    record("2026-08-22T00:10:00.000Z", "turn.completed", {
      usage: {
        input_tokens: 1000,
        cached_input_tokens: 500,
        output_tokens: 100,
        reasoning_output_tokens: 50,
        total_tokens: 1100,
      },
    }),
  ];

  try {
    await writeFile(eventPath, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
    const { stdout } = await execFileAsync(process.execPath, [
      SCRIPT,
      "--format", "json",
      "--through", "pa1",
      "--codex-dir", codexDir,
      "--claude-dir", claudeDir,
      eventPath,
    ]);
    const comparison = JSON.parse(stdout);
    const summary = comparison.rows[0].runs[0];
    assert.equal(summary.durationMs, 10 * 60 * 1000);
    assert.equal(summary.activeDurationMs, 10 * 60 * 1000);
    assert.equal(summary.totalDurationMs, 14 * 60 * 1000);
    assert.equal(comparison.runs[0].total.activeDurationMs, 10 * 60 * 1000);
    assert.equal(comparison.runs[0].total.totalDurationMs, 14 * 60 * 1000);
    assert.equal(summary.cost, 0.00621);
    assert.equal(comparison.runs[0].total.cost, 0.00621);
    assert.equal(summary.usage.total_tokens, 3300);
    assert.deepEqual(
      summary.usage.model_usage.map(({ model, cost_usd }) => ({ model, cost_usd })),
      [
        { model: "gpt-5.6-luna", cost_usd: 0.00046 },
        { model: "gpt-5.6-sol", cost_usd: 0.00575 },
      ],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("PA comparison prices each root turn with its phase agent model", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "ralph-phase-model-test-"));
  const codexDir = path.join(directory, "codex", "sessions");
  const claudeDir = path.join(directory, "claude");
  const eventPath = path.join(directory, "run-claude-fable-5.jsonl");
  await mkdir(codexDir, { recursive: true });
  await mkdir(claudeDir, { recursive: true });

  const record = (recordedAt, eventType, event) => ({
    recordedAt,
    threadId: "luna-thread",
    turnNumber: 1,
    eventType,
    event: { type: eventType, ...event },
  });
  const usage = {
    input_tokens: 1000,
    cached_input_tokens: 500,
    output_tokens: 100,
    reasoning_output_tokens: 50,
    total_tokens: 1100,
  };
  const events = [
    record("2026-08-22T00:00:00.000Z", "ralph.phase-status", {
      action: "turn-start",
      phaseStatus: { stage: "pa1", phase: "implement", allRequiredPassed: false },
      agentProfile: {
        provider: "codex",
        model: "gpt-5.6-luna",
        reasoningEffort: "max",
      },
    }),
    record("2026-08-22T00:00:00.000Z", "ralph.prompt", { prompt: "Implement pa1" }),
    record("2026-08-22T00:10:00.000Z", "turn.completed", { usage }),
  ];

  try {
    await writeFile(eventPath, `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
    const { stdout } = await execFileAsync(process.execPath, [
      SCRIPT,
      "--format", "json",
      "--through", "pa1",
      "--codex-dir", codexDir,
      "--claude-dir", claudeDir,
      eventPath,
    ]);
    const comparison = JSON.parse(stdout);
    const summary = comparison.rows[0].runs[0];
    assert.equal(summary.cost, 0.00023);
    assert.deepEqual(
      summary.usage.model_usage.map(({ model, cost_usd }) => ({ model, cost_usd })),
      [{ model: "gpt-5.6-luna", cost_usd: 0.00023 }],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("verification keeps provider turns on their own PA and splits upgrades and repairs exactly once", async t => {
  const work = await mkdtemp(path.join(os.tmpdir(), "ralph-repair-costs-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const shape = "v1opus-claude-opus-5-5-xhigh";
  const run = path.join(work, ".ralph", shape);
  await mkdir(path.join(run, "events"), { recursive: true });
  const records = [];
  let tick = 0;
  function emit(turnNumber, eventType, fields) {
    records.push(JSON.stringify({ turnNumber, eventType, threadId: "session-" + turnNumber,
      recordedAt: new Date(Date.UTC(2026, 11, 14) + 1000 * tick++).toISOString(),
      event: { type: eventType, ...fields } }));
  }
  function phase(n, stage, name, action, extra = {}) {
    emit(n, "ralph.phase-status", { action, phaseStatus: {
      stage, phase: name, allRequiredPassed: action === "checked", ...extra,
    } });
  }
  function turn(n, stage, name, extra) {
    phase(n, stage, name, "turn-start", extra);
    emit(n, "ralph.prompt", { prompt: "Verify changes" });
    emit(n, "turn.completed", { usage: {
      input_tokens: 800, cached_input_tokens: 600, output_tokens: 200, total_tokens: 1000,
    } });
    phase(n, stage, name, "checked", extra);
  }
  turn(1, "pa11", "audit");
  turn(2, "pa37", "format");
  phase(2, "pa37", "verify", "repair-required");
  turn(3, "pa11", "implement");
  turn(4, "pa11", "audit");
  phase(4, "pa37", "verify", "repair-required");
  turn(5, "pa13", "implement");
  turn(6, "pa13", "repairAudit", { repairFor: "pa37" });
  phase(6, "pa37", "verify", "checked");
  turn(7, "pa38", "audit");
  phase(7, "pa38", "verify", "repair-required");
  turn(8, "pa37", "implement");
  turn(9, "pa37", "repairAudit", { repairFor: "pa38" });
  phase(9, "pa38", "verify", "checked");
  emit(9, "ralph.turn-restart", { reason: "event-log-ahead-of-state" });
  turn(10, "pa39", "verify");
  // A subsequent release with a clean formatting check and an actual
  // verification turn. Later checks share the previous turn number.
  phase(10, "pa39", "format", "checked");
  turn(11, "pa39", "verify");
  turn(12, "pa15", "implement", { repairFor: "pa40" });
  await writeFile(path.join(run, "events/run.jsonl"), records.join("\n") + "\n");
  const { stdout } = await execFileAsync(process.execPath, [
    SCRIPT, "--format", "json", "--through", "pa88", "--work-dir", work,
    "--ralph-dir", path.join(work, ".ralph"), "--codex-dir", work, "--claude-dir", work, shape,
  ]);
  const { runs: [result], rows } = JSON.parse(stdout);
  const pa = name => rows.find(row => row.pa === name).runs[0];
  assert.equal(pa("pa11").phases, "audit:2,implement:1");
  assert.equal(pa("pa11").workBreakdown.original.tokens, 1000);
  assert.equal(pa("pa11").workBreakdown.repair.tokens, 2000);
  assert.equal(pa("pa13").phases, "implement:1,repairAudit:1");
  assert.equal(pa("pa37").phases, "format:1,implement:1,repairAudit:1");
  assert.equal(pa("pa38").phases, "audit:1");
  assert.equal(pa("pa39").workBreakdown.original.turns, 1);
  assert.equal(pa("pa39").workBreakdown.upgrade.turns, 1);
  assert.equal(result.turnDurations.length, 12);
  assert.equal(result.turnUsages[3].stage, "pa11");
  assert.equal(result.turnUsages[3].workKind, "repair");
  assert.equal(result.turnDurations[5].stage, "pa13");
  const { original, upgrade, repair } = result.total.workBreakdown;
  assert.deepEqual([original.turns, upgrade.turns, repair.turns], [3, 2, 7]);
  assert.equal(repair.durationMs, 7000);
  assert.equal(repair.cachedTokens, 4200);
  assert.equal(result.total.durationMs, 12000);
  assert.equal(result.total.usage.total_tokens, 12000);
  assert.equal(result.total.turns, 12);
  assert.ok(result.total.cost > 0);
  assert.ok(Math.abs(original.cost + upgrade.cost + repair.cost - result.total.cost) < 1e-9);
});
