import assert from "node:assert/strict";
import test from "node:test";
import { AgyEventConverter } from "../agy-events.js";

const conversationId = "fixture-session";
const model = "gemini-4-neon-low";
const pricing = globalThis.RALPH_MODEL_PRICING;

function init() {
  return { event: "init", conversation_id: conversationId, init: { model } };
}

function step(step_index, step_type, state, data = {}) {
  return {
    event: "step_update",
    step_update: { conversation_id: conversationId, step_index, step_type, state, ...data },
  };
}

function result(status, data = {}) {
  return { event: "result", result: { conversation_id: conversationId, status, ...data } };
}

test("agy deltas produce one message and command exit metadata reaches the cards", () => {
  const converter = new AgyEventConverter("gemini-4-neon");
  assert.deepEqual(converter.convert(init()), [
    { type: "thread.started", thread_id: conversationId }, { type: "turn.started" },
  ]);

  const start = converter.convert(step(2, "tool", "ACTIVE", {
    tool_name: "run_command", tool_info: { parameters: { CommandLine: "make test" } },
  }))[0];
  const end = converter.convert(step(2, "tool", "DONE", {
    tool_info: {
      output: "Created At: 2026-11-27T02:20:00Z\nCompleted At: 2026-11-27T02:20:01Z\nCommand exited with code 2.\n\nCommand output:\nfailed\r\n",
    },
  }))[0];
  assert.equal(start.type, "item.started");
  assert.deepEqual(end, {
    type: "item.completed",
    item: {
      id: start.item.id, type: "command_execution", command: "make test",
      status: "failed", exit_code: 2, aggregated_output: "failed\r\n",
    },
  });

  converter.convert(step(3, "tool", "ACTIVE", {
    tool_name: "write_file", tool_info: { parameters: { Path: "/work/sample.cpp" } },
  }));
  assert.deepEqual(converter.convert(step(3, "tool", "DONE")).map(({ item }) => item.changes), [
    [{ path: "/work/sample.cpp", kind: "update" }],
  ]);

  const partial = converter.convert(step(4, "agent_response", "ACTIVE", { text_delta: "All " }))[0];
  const message = converter.convert(step(4, "agent_response", "DONE", { text_delta: "set.\n" }))[0];
  assert.equal(partial.type, "item.started");
  assert.equal(message.item.id, partial.item.id);
  assert.equal(message.item.text, "All set.\n");
  assert.deepEqual(converter.convert(result("SUCCESS", { response: "All set.\n" })), []);
  assert.equal(converter.finish().at(-1).type, "turn.completed");
});

test("resumed agy conversations count only the current prompt, including checkpoint usage", () => {
  const converter = new AgyEventConverter(model, conversationId);
  converter.convert(init());
  const responseUsage = step(9, "agent_response", "DONE", {
    usage: { input_tokens: 100, cache_read_tokens: 900, output_tokens: 50, thinking_tokens: 40 },
  });
  const [firstCounter] = converter.convert(responseUsage);
  assert.equal(firstCounter.type, "codex.session.token_count");
  assert.equal(firstCounter.counter_scope, "turn");
  assert.ok(firstCounter.counter_id);
  assert.equal(firstCounter.usage.total_tokens, 1050);
  assert.deepEqual(converter.convert(responseUsage), []);
  const [secondCounter] = converter.convert(step(10, "checkpoint", "DONE", {
    usage: { input_tokens: 20, cache_read_tokens: 0, output_tokens: 5, thinking_tokens: 0 },
  }));
  assert.equal(secondCounter.counter_id, firstCounter.counter_id);
  assert.equal(secondCounter.usage.total_tokens, 1075);
  converter.convert(result("SUCCESS", {
    num_turns: 2, usage: { input_tokens: 1000, cache_read_tokens: 1500, output_tokens: 500 },
  }));
  const [completed] = converter.finish();
  const { usage } = completed;
  assert.equal(completed.type, "turn.completed");
  const cost = (120 * 3 + 900 * 0.15 + 55 * 15) / 1_000_000;
  assert.deepEqual({
    ...usage, model_usage: undefined,
  }, {
    input_tokens: 1020, cached_input_tokens: 900, output_tokens: 55,
    reasoning_output_tokens: 40, total_tokens: 1075, cost_usd: cost,
    model_usage: undefined,
  });
  assert.deepEqual(pricing.costBreakdown(usage).map(({ model, cost_usd }) => [model, cost_usd]), [
    ["gemini-4-neon-low", cost],
  ]);
});

test("fresh agy results fill in additional usage on the existing counter", () => {
  const converter = new AgyEventConverter(model);
  converter.convert(init());
  const [live] = converter.convert(step(1, "agent_response", "DONE", {
    usage: { input_tokens: 50, cache_read_tokens: 150, output_tokens: 10 },
  }));
  converter.convert(result("SUCCESS", {
    usage: { input_tokens: 75, cache_read_tokens: 150, output_tokens: 20 },
  }));
  const [final, completed] = converter.finish();
  assert.equal(live.usage.total_tokens, 210);
  assert.equal(final.type, "codex.session.token_count");
  assert.equal(final.counter_id, live.counter_id);
  assert.equal(final.usage.total_tokens, 245);
  assert.deepEqual(completed, { type: "turn.completed", usage: final.usage });

  const retry = new AgyEventConverter(model, conversationId);
  const [retryCounter] = retry.convert(step(2, "agent_response", "DONE", {
    usage: { input_tokens: 25 },
  })).filter((event) => event.type === "codex.session.token_count");
  assert.notEqual(retryCounter.counter_id, live.counter_id);
});

test("agy failures preserve usage and close pending tool cards", () => {
  const converter = new AgyEventConverter(model);
  converter.convert(init());
  converter.convert(step(2, "tool", "ACTIVE", {
    tool_name: "run_command", tool_info: { parameters: { CommandLine: "make" } },
  }));
  converter.convert(result("ERROR", {
    error: { message: "Capacity unavailable" },
    usage: { input_tokens: 70, cache_read_tokens: 30, output_tokens: 4 },
  }));
  const [tool, failure] = converter.finish();
  assert.equal(tool.item.status, "failed");
  assert.equal(failure.type, "turn.failed");
  assert.match(failure.error.message, /Capacity unavailable/);
  assert.equal(failure.usage.total_tokens, 104);
  assert.equal(new AgyEventConverter(model).finish().at(-1).type, "turn.failed");
});

test("headless permission denials appear on the timeline even on a successful result", () => {
  const converter = new AgyEventConverter(model);
  converter.convert(init());
  const [event] = converter.convert(result("SUCCESS", {
    denied_actions: [{ action: "command", display_name: "Bash" }],
  }));
  assert.equal(event.item.type, "mcp_tool_call");
  assert.equal(event.item.status, "failed");
  assert.match(event.item.error.message, /Bash/);
  assert.equal(converter.finish().at(-1).type, "turn.completed");
});

test("native goals accept the completion marker after a continuation and hide it from cards", () => {
  const converter = new AgyEventConverter(model, null, { requireGoalCompletion: true });
  converter.convert(init());
  const first = converter.convert(step(1, "agent_response", "DONE", { text_delta: "First\n" }));
  converter.convert(step(2, "system_message", "DONE"));
  converter.convert(step(3, "agent_response", "ACTIVE", { text_delta: "Second\n<!-- GOAL" }));
  const last = converter.convert(step(3, "agent_response", "DONE", { text_delta: "_COMPLETE -->\n" }));
  assert.deepEqual(converter.convert(result("SUCCESS", {
    response: "First\nSecond\n<!-- GOAL_COMPLETE -->\n",
  })), []);
  assert.deepEqual([first[0].item.text, last[0].item.text], ["First\n", "Second\n"]);
  assert.equal(converter.finish().at(-1).type, "turn.completed");
});

test("a successful agy response alone cannot complete a native goal", () => {
  const converter = new AgyEventConverter(model, null, { requireGoalCompletion: true });
  converter.convert(init());
  converter.convert(result("SUCCESS", {
    response: "Partial progress",
    usage: { input_tokens: 20, cache_read_tokens: 80, output_tokens: 12 },
  }));
  const terminal = converter.finish().at(-1);
  assert.equal(terminal.type, "turn.failed");
  assert.match(terminal.error.message, /without reporting native goal completion/);
  assert.equal(terminal.usage.total_tokens, 112);
});

test("Gemini 4 models use their separate standard list prices with effort suffixes", () => {
  const usage = { input_tokens: 2_000_000, cached_input_tokens: 1_000_000, output_tokens: 1_000_000 };
  assert.equal(pricing.estimateCost(usage, "gemini-4-neon-xhigh"), 18.15);
  assert.equal(pricing.estimateCost(usage, "gemini-4-carbon-high"), 24.2);
  assert.equal(pricing.estimateCost(usage, "gemini-4-argon-medium"), 24.2);
  assert.equal(pricing.estimateCost(usage, "gemini-4-hydrogen-low"), 9.075);
  assert.equal(pricing.estimateCost(usage, "gemini-pro-orchestrator-neon"), null);
});
