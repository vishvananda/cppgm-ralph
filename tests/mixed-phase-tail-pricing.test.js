import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const RUN_NAME = "fixture-claude-fable-5-xhigh";
const LUNA_THREAD = "11111111-1111-4111-8111-111111111111";
const FABLE_THREAD_2 = "22222222-2222-4222-8222-222222222222";
const FABLE_THREAD_3 = "33333333-3333-4333-8333-333333333333";

test("tail detail prices historical root turns with their phase models", async (t) => {
  const originalCwd = process.cwd();
  const originalCodexHome = process.env.CODEX_HOME;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ralph-mixed-tail-price-"));
  t.after(async () => {
    process.chdir(originalCwd);
    if (originalCodexHome == null) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    await fs.rm(root, { recursive: true, force: true });
  });

  await fs.writeFile(path.join(root, "fixture.config.json"), JSON.stringify({
    name: "fixture",
    provider: "claude",
    model: "claude-fable-5",
    reasoningEffort: "xhigh",
    workdir: path.join(root, "work"),
  }));
  const eventsDir = path.join(root, ".ralph", RUN_NAME, "events");
  await fs.mkdir(eventsDir, { recursive: true });
  await writeJsonl(path.join(eventsDir, "run.jsonl"), [
    ...turnEvents(1, LUNA_THREAD, "gpt-5.6-luna", "2026-08-22T14:00:00", null),
    ...turnEvents(2, FABLE_THREAD_2, "claude-fable-5", "2026-08-22T14:01:00", 0.01234),
    ...turnEvents(3, FABLE_THREAD_3, "claude-fable-5", "2026-08-22T14:02:00", 0.01234),
  ]);

  process.chdir(root);
  process.env.CODEX_HOME = path.join(root, "codex");
  const serverUrl = pathToFileURL(path.join(originalCwd, "ralph-viz", "server.js"));
  serverUrl.searchParams.set("mixed-tail-price-test", String(Date.now()));
  const { requestHandler } = await import(serverUrl.href);
  const response = await requestJson(
    requestHandler,
    `/api/run/${encodeURIComponent(`${RUN_NAME}/run`)}?codex=tail&tailTurns=2&usage=fast`,
  );

  assert.equal(response.status, 200);
  assert.equal(response.body.events.some((event) => event.turnNumber === 1), false);
  const firstTurn = response.body.shapeUsage.runs[0].turnUsages
    .find((entry) => entry.turnNumber === 1);
  assert.equal(firstTurn.usage.model_usage[0].model, "gpt-5.6-luna");
  assert.ok(Math.abs(firstTurn.usage.cost_usd - 0.00023) < 1e-12);
  assert.deepEqual(
    response.body.shapeUsage.usage.model_usage.map((entry) => entry.model),
    ["claude-fable-5", "gpt-5.6-luna"],
  );
});

test("combined fast usage keeps completed Opus dollars and estimates the live alias turn", async (t) => {
  const originalCwd = process.cwd();
  const originalCodexHome = process.env.CODEX_HOME;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ralph-opus-alias-price-"));
  t.after(async () => {
    process.chdir(originalCwd);
    if (originalCodexHome == null) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    await fs.rm(root, { recursive: true, force: true });
  });
  const runName = "fixture-opus-high";
  await fs.writeFile(path.join(root, "fixture.config.json"), JSON.stringify({
    name: "fixture", provider: "claude", model: "opus", reasoningEffort: "high",
    workdir: path.join(root, "work"),
  }));
  const eventsDir = path.join(root, ".ralph", runName, "events");
  await fs.mkdir(eventsDir, { recursive: true });
  await writeJsonl(path.join(eventsDir, "run.jsonl"), [
    ...turnEvents(1, FABLE_THREAD_2, "opus", "2026-10-25T14:00", 0.01234),
    ...turnEvents(2, FABLE_THREAD_3, "opus", "2026-10-25T14:01", null).slice(0, 2),
  ]);
  process.chdir(root);
  process.env.CODEX_HOME = path.join(root, "codex");
  const serverUrl = pathToFileURL(path.join(originalCwd, "ralph-viz", "server.js"));
  serverUrl.searchParams.set("opus-alias-price-test", String(Date.now()));
  const { requestHandler } = await import(serverUrl.href);
  const url = `/api/run/${encodeURIComponent(`${runName}/run`)}?codex=tail&tailTurns=1&maxEventsPerTurn=50&usage=fast`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await requestJson(requestHandler, url);
    assert.equal(response.status, 200);
    const shape = response.body.shapeUsage;
    assert.equal(shape.usage.total_tokens, 2200);
    assert.ok(Math.abs(shape.usage.cost_usd - 0.01644) < 1e-12, JSON.stringify(shape));
    assert.equal(shape.runs[0].turnUsages.find(entry => entry.turnNumber === 1).usage.cost_usd, 0.01234);
    assert.ok(Math.abs(shape.runs[0].turnUsages.find(entry => entry.turnNumber === 2).usage.cost_usd - 0.0041) < 1e-12);
  }
});

for (const childModel of ["opus", "gpt-6-luna"]) {
  test(`tail usage retains historical ${childModel} child costs and root provider dollars`, async (t) => {
    const originalCwd = process.cwd();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ralph-historical-child-price-"));
    t.after(async () => {
      process.chdir(originalCwd);
      await fs.rm(root, { recursive: true, force: true });
    });
    const runName = "fixture-opus-high";
    await fs.writeFile(path.join(root, "fixture.config.json"), JSON.stringify({
      name: "fixture", provider: "claude", model: "opus", reasoningEffort: "high",
      workdir: path.join(root, "work"),
    }));
    const eventsDir = path.join(root, ".ralph", runName, "events");
    await fs.mkdir(eventsDir, { recursive: true });
    const childUsage = { input_tokens: 1000, cached_input_tokens: 500,
      output_tokens: 100, total_tokens: 1100 };
    await writeJsonl(path.join(eventsDir, "run.jsonl"), [
      ...turnEvents(1, FABLE_THREAD_2, "opus", "2026-10-25T14:00", 0.01234),
      { recordedAt: "2026-10-25T14:00:03.000Z", threadId: FABLE_THREAD_2, turnNumber: 1,
        eventType: "item.completed", event: { item: { type: "subagent", id: "child",
          agent_thread_id: "child", parent_thread_id: FABLE_THREAD_2,
          model: childModel, usage: childUsage } } },
      ...turnEvents(2, FABLE_THREAD_3, "opus", "2026-10-25T14:01", null).slice(0, 2),
    ]);
    process.chdir(root);
    const serverUrl = pathToFileURL(path.join(originalCwd, "ralph-viz", "server.js"));
    serverUrl.searchParams.set("historical-child-price-test", `${childModel}-${Date.now()}`);
    const { requestHandler } = await import(serverUrl.href);
    const pricing = globalThis.RALPH_MODEL_PRICING;
    const childCost = pricing.estimateCost(childUsage, childModel);
    const url = `/api/run/${encodeURIComponent(`${runName}/run`)}?codex=tail&tailTurns=1&usage=fast`;
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await requestJson(requestHandler, url);
      assert.equal(response.status, 200);
      const shape = response.body.shapeUsage;
      assert.equal(shape.usage.total_tokens, 3300, "all root and historical child tokens survive the tail view");
      assert.ok(Math.abs(shape.usage.cost_usd - (0.01234 + childCost + 0.0041)) < 1e-12,
        JSON.stringify(shape.usage));
      const first = shape.runs[0].turnUsages.find(entry => entry.turnNumber === 1).usage;
      assert.ok(Math.abs(first.cost_usd - (0.01234 + childCost)) < 1e-12);
    }
  });
}

test("resumed turns reconcile each attempt's provider cost before summing the turn", async (t) => {
  const originalCwd = process.cwd();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ralph-attempt-price-"));
  t.after(async () => {
    process.chdir(originalCwd);
    await fs.rm(root, { recursive: true, force: true });
  });
  const runName = "fixture-opus-high";
  await fs.writeFile(path.join(root, "fixture.config.json"), JSON.stringify({
    name: "fixture", provider: "claude", model: "opus", reasoningEffort: "high",
  }));
  const eventsDir = path.join(root, ".ralph", runName, "events");
  await fs.mkdir(eventsDir, { recursive: true });
  const resumed = turnEvents(1, FABLE_THREAD_2, "opus", "2026-10-25T14:01", 0.01234);
  // The same provider thread resumes with cumulative counters, but its result
  // reconciles only this attempt's 1100-token delta.
  resumed[1].event.usage = { input_tokens: 2000, cached_input_tokens: 1000,
    output_tokens: 200, total_tokens: 2200 };
  await writeJsonl(path.join(eventsDir, "run.jsonl"), [
    ...turnEvents(1, FABLE_THREAD_2, "opus", "2026-10-25T14:00", null).slice(0, 2),
    ...resumed,
    ...turnEvents(2, FABLE_THREAD_3, "opus", "2026-10-25T14:02", null).slice(0, 2),
  ]);
  process.chdir(root);
  const serverUrl = pathToFileURL(path.join(originalCwd, "ralph-viz", "server.js"));
  serverUrl.searchParams.set("attempt-price-test", String(Date.now()));
  const { requestHandler } = await import(serverUrl.href);
  const response = await requestJson(requestHandler,
    `/api/run/${encodeURIComponent(`${runName}/run`)}?codex=tail&tailTurns=1&usage=fast`);
  assert.equal(response.status, 200);
  const shape = response.body.shapeUsage;
  assert.equal(shape.usage.total_tokens, 3300);
  assert.ok(Math.abs(shape.usage.cost_usd - (0.0041 + 0.01234 + 0.0041)) < 1e-12,
    JSON.stringify(shape.usage));
});

test("cached fast usage retains a failed attempt when Neon resumes with live counters", async (t) => {
  const originalCwd = process.cwd();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ralph-neon-attempt-"));
  t.after(async () => {
    process.chdir(originalCwd);
    await fs.rm(root, { recursive: true, force: true });
  });
  const runName = "fixture-gemini-4-neon-xhigh";
  const model = "gemini-4-neon";
  await fs.writeFile(path.join(root, "fixture.config.json"), JSON.stringify({
    name: "fixture", provider: "agy", model, reasoningEffort: "xhigh",
  }));
  const eventsDir = path.join(root, ".ralph", runName, "events");
  await fs.mkdir(eventsDir, { recursive: true });
  const filePath = path.join(eventsDir, "run.jsonl");
  const [firstStart, , stopped] = turnEvents(1, "neon-session", model, "2026-11-28T10:00", null);
  firstStart.event.agentProfile.provider = "agy";
  stopped.event.type = stopped.eventType = "turn.failed";
  await writeJsonl(filePath, [firstStart, stopped]);

  process.chdir(root);
  const serverUrl = pathToFileURL(path.join(originalCwd, "ralph-viz", "server.js"));
  serverUrl.searchParams.set("neon-attempt-test", String(Date.now()));
  const { requestHandler } = await import(serverUrl.href);
  const url = `/api/run/${encodeURIComponent(`${runName}/run`)}?codex=tail&tailTurns=2&usage=fast`;
  const first = await requestJson(requestHandler, url);
  assert.equal(first.status, 200);
  assert.equal(first.body.shapeUsage.usage.total_tokens, 1100);

  const [secondStart, live] = turnEvents(1, "neon-session", model, "2026-11-28T10:01", null);
  secondStart.event.agentProfile.provider = "agy";
  live.event.counter_scope = "turn";
  live.event.counter_id = "resumed-attempt";
  live.event.usage = { input_tokens: 500, cached_input_tokens: 200, output_tokens: 100, total_tokens: 600 };
  await fs.appendFile(filePath, `${[secondStart, live].map(JSON.stringify).join("\n")}\n`);
  const resumed = await requestJson(requestHandler, url);
  assert.equal(resumed.status, 200);
  const { usage } = resumed.body.shapeUsage;
  assert.equal(usage.total_tokens, 1700);
  assert.ok(Math.abs(usage.cost_usd - (800 * 3 + 700 * 0.15 + 200 * 15) / 1_000_000) < 1e-12);
});

function turnEvents(turnNumber, threadId, model, minutePrefix, totalCostUsd) {
  const usage = {
    input_tokens: 1000,
    cached_input_tokens: 500,
    output_tokens: 100,
    reasoning_output_tokens: 0,
    total_tokens: 1100,
    ...(totalCostUsd == null ? {} : { total_cost_usd: totalCostUsd }),
  };
  return [
    {
      recordedAt: `${minutePrefix}:00.000Z`,
      threadId,
      turnNumber,
      eventType: "ralph.phase-status",
      event: {
        type: "ralph.phase-status",
        action: "turn-start",
        agentProfile: { provider: model.startsWith("gpt-") ? "codex" : "claude", model },
      },
    },
    {
      recordedAt: `${minutePrefix}:01.000Z`,
      threadId,
      turnNumber,
      eventType: "codex.session.token_count",
      event: { type: "codex.session.token_count", thread_id: threadId, usage },
    },
    {
      recordedAt: `${minutePrefix}:02.000Z`,
      threadId,
      turnNumber,
      eventType: "turn.completed",
      event: { type: "turn.completed", thread_id: threadId, usage },
    },
  ];
}

async function writeJsonl(filePath, records) {
  await fs.writeFile(filePath, `${records.map(JSON.stringify).join("\n")}\n`);
}

async function requestJson(requestHandler, url) {
  const response = {
    status: null,
    rawBody: "",
    writeHead(status) {
      this.status = status;
    },
    end(body = "") {
      this.rawBody = String(body);
    },
  };
  await requestHandler({ method: "GET", url, headers: { host: "localhost" } }, response);
  return { status: response.status, body: JSON.parse(response.rawBody) };
}
