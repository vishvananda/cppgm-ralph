import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { normalizeAgyUsage } from "./agy-events.js";

const pricing = globalThis.RALPH_MODEL_PRICING;
const defaultBrainDir = path.join(os.homedir(), ".gemini", "antigravity-cli", "brain");
const conversationIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const transcriptCache = new Map();

export async function enrichAgySubagentEvents(events, { brainDir = defaultBrainDir, onSourceFile } = {}) {
  const transcripts = new Map();
  for (const record of events) {
    const item = record.event?.item;
    if (record.eventType !== "item.completed" || item?.type !== "subagent" || item.provider !== "agy") continue;
    const id = item.task_id;
    if (typeof id !== "string" || !conversationIdPattern.test(id) || transcripts.has(id)) continue;
    const transcript = path.join(brainDir, id, ".system_generated", "logs", "transcript.jsonl");
    onSourceFile?.(transcript);
    transcripts.set(id, transcript);
  }
  const children = new Map(await Promise.all([...transcripts].map(async ([id, transcript]) =>
    [id, await readChild(transcript)])));
  const attributed = new Set();

  return events.map((record) => {
    const item = record.event?.item;
    if (record.eventType !== "item.completed" || item?.type !== "subagent" || item.provider !== "agy") return record;
    const child = children.get(item.task_id);
    const usage = attributed.has(item.task_id) ? null : child?.usage;
    if (usage) attributed.add(item.task_id);
    // The parent event completes the launch tool call. Keep its timestamp for
    // turn attribution and read the child's runtime and usage separately.
    return { ...record, event: { ...record.event, item: {
      ...item,
      ...(usage ? {
        agent_thread_id: item.task_id,
        model: usage.model_usage.length === 1 ? usage.model_usage[0].model : undefined,
        subagent_tokens: usage.total_tokens,
        usage,
      } : {}),
      launch_duration_ms: item.launch_duration_ms ?? item.duration_ms,
      duration_ms: child?.durationMs ?? 0,
      child_last_activity_at: child?.lastAt ?? null,
    } } };
  });
}

async function readChild(transcript) {
  try {
    const info = await stat(transcript);
    const fingerprint = `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
    const cached = transcriptCache.get(transcript);
    if (cached?.fingerprint === fingerprint) return cached.child;
    const child = readTranscript(transcript).catch(() => null);
    if (transcriptCache.size >= 1024 && !cached) {
      transcriptCache.delete(transcriptCache.keys().next().value);
    }
    transcriptCache.set(transcript, { fingerprint, child });
    return child;
  } catch {
    return null;
  }
}

async function readTranscript(transcript) {
  const input = createReadStream(transcript, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let firstMs = Infinity;
  let lastMs = -Infinity;
  const requests = new Map();
  for await (const line of lines) {
    try {
      const step = JSON.parse(line);
      const time = Date.parse(step?.created_at ?? "");
      if (Number.isFinite(time)) {
        firstMs = Math.min(firstMs, time);
        lastMs = Math.max(lastMs, time);
      }
      if (typeof step?.model === "string" && step.model.trim()) {
        const usage = normalizeAgyUsage(step);
        if (usage.total_tokens > 0) {
          const key = Number.isSafeInteger(step.step_index) ? step.step_index : Symbol();
          requests.set(key, { model: step.model.trim(), usage });
        }
      }
    } catch {
      // The CLI may still be writing the last line.
    }
  }
  const usageByModel = new Map();
  for (const { model, usage } of requests.values()) {
    usageByModel.set(model, pricing.addUsage(usageByModel.get(model), usage));
  }
  let usage = null;
  for (const [model, modelUsage] of usageByModel) {
    usage = pricing.addUsage(usage, pricing.attributeUsage(modelUsage, model));
  }
  return {
    durationMs: lastMs > firstMs ? lastMs - firstMs : 0,
    lastAt: Number.isFinite(lastMs) ? new Date(lastMs).toISOString() : null,
    usage,
  };
}
