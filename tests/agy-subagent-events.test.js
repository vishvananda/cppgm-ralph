import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { enrichAgySubagentEvents } from "../agy-subagent-events.js";

test("Antigravity child runtime and model usage come from its transcript", async (t) => {
  const brainDir = await mkdtemp(path.join(os.tmpdir(), "ralph-agy-brain-"));
  t.after(() => rm(brainDir, { recursive: true, force: true }));
  const id = "b23c52be-cca7-488d-9a61-9b4453f9c9aa";
  const transcript = path.join(brainDir, id, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(path.dirname(transcript), { recursive: true });
  await writeFile(transcript, [
    '{"created_at":"2026-12-02T21:44:55Z","type":"SYSTEM_MESSAGE"}',
    JSON.stringify({ created_at: "2026-12-02T21:46:00Z", step_index: 1,
      model: "gemini-4-neon-xhigh", input_tokens: 1000, cache_read_tokens: 2000, output_tokens: 20 }),
    JSON.stringify({ created_at: "2026-12-02T21:46:00Z", step_index: 1,
      model: "gemini-4-neon-xhigh", input_tokens: 1000, cache_read_tokens: 2000, output_tokens: 100 }),
    JSON.stringify({ created_at: "2026-12-02T21:47:51Z", step_index: 2,
      model: "gemini-4-carbon", input_tokens: 500, cache_read_tokens: 500, output_tokens: 50 }),
    '{"created_at":',
  ].join("\n"));

  const launch = {
    recordedAt: "2026-12-02T21:44:55.164Z", threadId: "parent", turnNumber: 52,
    eventType: "item.completed", event: { item: {
      id: "agy-step-31-subagent-0", type: "subagent", provider: "agy", task_id: id, duration_ms: 9913,
    } },
  };
  const claude = { ...launch, event: { item: { ...launch.event.item, provider: "claude" } } };
  const missing = { ...launch, event: { item: {
    ...launch.event.item, task_id: "9955a954-d001-4346-a01f-62854e6d4da9",
  } } };
  const replay = { ...launch, turnNumber: 53 };
  const sources = [];
  const events = await enrichAgySubagentEvents([launch, claude, missing, replay], {
    brainDir, onSourceFile: (source) => sources.push(source),
  });
  assert.equal(events.length, 4);
  const child = events[0].event.item;
  assert.equal(child.duration_ms, 176_000);
  assert.equal(child.launch_duration_ms, 9913);
  assert.equal(child.child_last_activity_at, "2026-12-02T21:47:51.000Z");
  assert.equal(child.agent_thread_id, id);
  assert.equal(child.subagent_tokens, 4150);
  assert.equal(child.usage.cached_input_tokens, 2500);
  assert.equal(child.usage.output_tokens, 150);
  assert.equal(child.model, undefined);
  assert.deepEqual(child.usage.model_usage.map(({ model, cost_usd }) => [model, cost_usd]), [
    ["gemini-4-carbon", 0.0031],
    ["gemini-4-neon-xhigh", 0.0048],
  ]);
  assert.equal(child.usage.cost_usd.toFixed(4), "0.0079");
  assert.equal(events[0].recordedAt, launch.recordedAt);
  assert.equal(events[0].turnNumber, 52);
  assert.equal(launch.event.item.duration_ms, 9913);
  assert.equal(events[1], claude);
  assert.equal(events[2].event.item.duration_ms, 0);
  assert.equal(events[2].event.item.child_last_activity_at, null);
  assert.equal(events[2].event.item.usage, undefined);
  assert.equal(events[3].event.item.usage, undefined);
  assert.equal(sources.length, 2);
  assert.equal(sources[0], transcript);

  await appendFile(transcript, '"2026-12-02T21:49:00Z"}\n');
  const [refreshed] = await enrichAgySubagentEvents([launch], { brainDir });
  assert.equal(refreshed.event.item.duration_ms, 245_000);
});
