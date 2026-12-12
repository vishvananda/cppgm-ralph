import { randomUUID } from "node:crypto";
import "./ralph-viz/model-pricing.js";

export const AGY_DEFAULT_MODEL = "gemini-4-neon";

export function agyModelEffort(model) {
  return /-(low|medium|high|xhigh|max)$/.exec(model)?.[1] ?? null;
}

const pricing = globalThis.RALPH_MODEL_PRICING;
const goalCompletionMarker = /[ \t]*<!-- GOAL_COMPLETE -->\s*$/;
const terminalStates = new Set(["DONE", "ERROR", "FAILED", "CANCELLED", "CANCELED", "SKIPPED"]);
const editTools = new Set([
  "edit_file", "write_file", "write_to_file", "replace_file_content", "multi_replace_file_content",
  "sed_file", "notebook_edit",
]);

export function isAgyFileEditTool(name) {
  return editTools.has(name);
}

// agy reports fresh input separately from cache reads, and thinking is
// already included in output. Ralph uses inclusive input and output totals.
export function normalizeAgyUsage(usage) {
  const input = Number(usage.input_tokens) || 0;
  const cached = Number(usage.cache_read_tokens) || 0;
  const output = Number(usage.output_tokens) || 0;
  return {
    input_tokens: input + cached,
    cached_input_tokens: cached,
    output_tokens: output,
    reasoning_output_tokens: Number(usage.thinking_tokens) || 0,
    total_tokens: input + cached + output,
  };
}

function asText(value) {
  return typeof value === "string" ? value : value == null ? "" : JSON.stringify(value);
}

function itemEvent(type, item) {
  return { type, item };
}

function toolItems(id, step, status) {
  const tool = step.tool_info ?? {};
  const name = tool.name ?? step.tool_name ?? "tool";
  const args = tool.parameters ?? {};
  const error = tool.error ? { message: tool.error.message ?? asText(tool.error) } : null;
  const duration = Number.isFinite(step.duration_seconds)
    ? { duration_ms: Math.round(step.duration_seconds * 1000) }
    : {};
  const base = { id, status, ...duration, ...(error ? { error } : {}) };
  const subagents = step.subagent_info?.subagents;
  if (Array.isArray(subagents) && subagents.length > 0) {
    return subagents.map((agent, index) => ({
      ...base,
      id: `${id}-subagent-${index}`,
      type: "subagent",
      provider: "agy",
      description: agent.role || name,
      subagent_type: agent.type_name,
      task_id: agent.conversation_id,
      ...(tool.output != null ? { result: asText(tool.output) } : {}),
    }));
  }
  if (name === "run_command") {
    const output = asText(tool.output ?? error?.message);
    const commandResult = /^Created At: [^\r\n]+\r?\nCompleted At: [^\r\n]+\r?\nCommand exited with code (-?\d+)\.\r?\n(?:\r?\nCommand output:\r?\n)?/.exec(output);
    const exitCode = tool.exit_code ?? tool.output?.exit_code ??
      (commandResult ? Number(commandResult[1]) : null);
    return [{
      ...base,
      type: "command_execution",
      status: status === "completed" && Number.isInteger(exitCode) && exitCode !== 0 ? "failed" : status,
      command: args.CommandLine ?? args.command ?? "",
      aggregated_output: commandResult ? output.slice(commandResult[0].length) : output,
      exit_code: Number.isInteger(exitCode) ? exitCode : null,
    }];
  }
  const target = args.TargetFile ?? args.Path ?? args.FilePath ?? args.AbsolutePath ?? args.path;
  if (isAgyFileEditTool(name) && status === "completed" && typeof target === "string") {
    return [{ ...base, type: "file_change", changes: [{ path: target, kind: "update" }] }];
  }
  if (isAgyFileEditTool(name) && status === "in_progress") return [];
  if (name === "search_web" && status === "completed") {
    const query = args.Query ?? args.query;
    if (typeof query === "string") return [{ ...base, type: "web_search", query }];
  }
  if (name === "search_web" && status === "in_progress") return [];
  return [{
    ...base,
    type: "mcp_tool_call",
    server: "agy",
    tool: name,
    input: typeof target === "string" ? { ...args, path: target } : args,
    ...(tool.output != null ? { result: tool.output } : {}),
  }];
}

export class AgyEventConverter {
  constructor(model, conversationId = null, { requireGoalCompletion = false } = {}) {
    this.model = model;
    this.conversationId = conversationId;
    this.resumed = Boolean(conversationId);
    this.requireGoalCompletion = requireGoalCompletion;
    this.started = false;
    this.steps = new Map();
    this.stepUsage = null;
    this.counterId = randomUUID();
    this.result = null;
    this.responseMessages = [];
    this.error = null;
  }

  convert(record) {
    const payload = record?.[record.event];
    if (!payload || this.result) return [];
    const events = [];
    if (record.event === "init") this.model = payload.model || this.model;
    const id = record.conversation_id ?? payload.conversation_id;
    if (typeof id === "string" && id) {
      if (this.conversationId && this.conversationId !== id) {
        this.error = "agy reported a different conversation ID";
        return [];
      }
      this.conversationId = id;
      if (!this.started) {
        this.started = true;
        events.push({ type: "thread.started", thread_id: id }, { type: "turn.started" });
      }
    }
    if (record.event === "step_update") events.push(...this.updateStep(payload));
    if (record.event === "result") {
      this.result = payload;
      const denied = Array.isArray(payload.denied_actions)
        ? [...new Set(payload.denied_actions.map((action) => action?.display_name || action?.action).filter(Boolean))]
        : [];
      if (denied.length) {
        events.push(itemEvent("item.completed", {
          id: "agy-permissions", type: "mcp_tool_call", server: "agy", tool: "permission",
          status: "failed",
          error: { message: `agy denied these actions in headless mode: ${denied.join(", ")}` },
        }));
      }
      const text = typeof payload.response === "string" ? this.displayText(payload.response) : "";
      const finalText = text.trim();
      if (finalText && finalText !== this.responseMessages.at(-1)?.trim() &&
          finalText !== this.responseMessages.join("").trim()) {
        events.push(itemEvent("item.completed", {
          id: "agy-result", type: "agent_message", text,
        }));
      }
    }
    return events;
  }

  displayText(text) {
    return this.requireGoalCompletion ? text.replace(goalCompletionMarker, "") : text;
  }

  updateStep(step) {
    if (!Number.isSafeInteger(step.step_index) || step.step_type === "user_input") return [];
    const id = `agy-step-${step.step_index}`;
    const previous = this.steps.get(id);
    if (previous?.terminal) return [];
    const current = {
      ...previous,
      ...step,
      text: (previous?.text ?? "") + (step.text_delta ?? ""),
      tool_info: {
        ...previous?.tool_info,
        ...step.tool_info,
        parameters: { ...previous?.tool_info?.parameters, ...step.tool_info?.parameters },
      },
      terminal: terminalStates.has(step.state),
    };
    this.steps.set(id, current);
    const events = this.updateStepItems(id, step, previous, current);
    if (current.terminal && current.usage) {
      const usage = normalizeAgyUsage(current.usage);
      if (usage.total_tokens > 0) {
        this.stepUsage = pricing.addUsage(this.stepUsage, usage);
        events.push(this.usageEvent(this.stepUsage));
      }
    }
    return events;
  }

  updateStepItems(id, step, previous, current) {
    if (step.step_type === "tool" || current.tool_name || current.subagent_info) {
      const status = current.terminal
        ? (step.state === "DONE" && !current.tool_info.error ? "completed" : "failed")
        : "in_progress";
      const events = [];
      const items = toolItems(id, current, status);
      // Close the running command/tool card if the terminal event resolves to
      // a different card type, such as a file change or a subagent invocation.
      const nextKeys = new Set(items.map((item) => `${item.type}:${item.id}`));
      for (const item of previous?.items ?? []) {
        if (!nextKeys.has(`${item.type}:${item.id}`)) {
          events.push(itemEvent("item.completed", { ...item, status, ...(current.tool_info.error
            ? { error: { message: current.tool_info.error.message } }
            : {}) }));
        }
      }
      current.items = items;
      const eventType = current.terminal ? "item.completed" : previous?.items?.length
        ? "item.updated" : "item.started";
      events.push(...items.map((item) => itemEvent(eventType, item)));
      return events;
    }
    const type = step.step_type === "agent_response" ? "agent_message"
      : ["reasoning", "thinking", "thought"].includes(step.step_type) ? "reasoning" : null;
    if (!type) return [];
    const text = type === "agent_message" ? this.displayText(current.text) : current.text;
    if (current.terminal && type === "agent_message" && text.trim()) this.responseMessages.push(text);
    if ((!current.terminal && previous?.text) || !text.trim()) return [];
    const eventType = current.terminal ? "item.completed" : "item.started";
    return [itemEvent(eventType, { id, type, text })];
  }

  usageEvent(usage) {
    return {
      type: "codex.session.token_count",
      thread_id: this.conversationId,
      counter_scope: "turn",
      counter_id: this.counterId,
      usage: pricing.attributeUsage(usage, this.model),
    };
  }

  finish(failure = null) {
    const resultFailed = Boolean(this.result && this.result.status !== "SUCCESS");
    const resultDetail = resultFailed
      ? (this.result.error?.message ?? this.result.error ?? this.result.status)
      : null;
    const resultError = resultFailed
      ? (resultDetail ? `agy: ${asText(resultDetail)}` : "agy returned a result without a status")
      : null;
    const resultDetailText = resultDetail != null ? asText(resultDetail) : "";
    let error = resultError
      ? (failure && resultDetailText && !failure.includes(resultDetailText) && !resultDetailText.includes(failure)
        ? `${resultError} (${failure})`
        : resultError)
      : (failure ?? this.error);
    if (!error && !this.result) {
      error = "agy returned no result";
    }
    if (!error && this.requireGoalCompletion && !goalCompletionMarker.test(this.result.response ?? "")) {
      error = "agy finished the turn without reporting native goal completion";
    }
    const events = [];
    for (const step of this.steps.values()) {
      if (step.terminal) continue;
      for (const item of step.items ?? []) {
        events.push(itemEvent("item.completed", {
          ...item, status: "failed", error: { message: error ?? "agy ended before the tool result" },
        }));
      }
    }
    let total = this.stepUsage;
    // The result includes earlier prompts on resume. For a fresh conversation
    // it can also cover usage missing from the step stream. Keep the live
    // counter monotonic when reconciling the two sources.
    if (!this.resumed && this.result?.usage) {
      const resultUsage = normalizeAgyUsage(this.result.usage);
      const fields = Object.keys(resultUsage);
      if (!total || fields.every((key) => resultUsage[key] >= total[key])) {
        if (total && fields.some((key) => resultUsage[key] > total[key])) {
          events.push(this.usageEvent(resultUsage));
        }
        total = resultUsage;
      }
    }
    const usage = pricing.attributeUsage(total, this.model);
    const errorCode = this.result?.error?.code ?? this.result?.error?.reason ??
      (this.result?.status && !["SUCCESS", "ERROR", "FAILED"].includes(this.result.status) ? this.result.status : null);
    const stopReason = this.result?.finish_reason ?? this.result?.finishReason ??
      this.result?.stop_reason ?? this.result?.stopReason ?? null;
    events.push(error
      ? {
          type: "turn.failed",
          error: {
            message: error,
            ...(errorCode ? { code: errorCode } : {}),
            ...(stopReason ? { stopReason } : {}),
          },
          usage,
        }
      : { type: "turn.completed", usage });
    return events;
  }
}
