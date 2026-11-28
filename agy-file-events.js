import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isAgyFileEditTool } from "./agy-events.js";

const conversationsDir = path.join(os.homedir(), ".gemini", "antigravity-cli", "conversations");
const conversationIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const maxStepBytes = 2 * 1024 * 1024;
const decoder = new TextDecoder();
let sqliteModule;

export async function addAgyFileDetails(records, {
  directory = conversationsDir, outputLimit = 20_000, onSourceFile,
} = {}) {
  const conversations = new Map();
  records.forEach((record, index) => {
    const item = record.event?.item;
    if (record.eventType !== "item.completed" || !item || item.error ||
        item.status === "failed" || !conversationIdPattern.test(record.threadId ?? "")) return;
    const step = /^agy-step-(\d+)$/.exec(item.id)?.[1];
    if (step == null || !Number.isSafeInteger(Number(step))) return;
    const read = item.server === "agy" && item.tool === "read_file" && !item.line_range;
    const edit = (item.server === "agy" && isAgyFileEditTool(item.tool)) ||
      (item.type === "file_change" && item.changes?.length === 1 && !item.changes[0].diff);
    const file = read || edit ? item.input?.path ?? item.input?.Path ?? item.changes?.[0]?.path : null;
    if (typeof file !== "string" || !file) return;
    const jobs = conversations.get(record.threadId) ?? [];
    jobs.push({ index, step: Number(step), item, file, read });
    conversations.set(record.threadId, jobs);
  });
  if (!conversations.size) return records;

  // Node versions without SQLite can still display the stream's summaries.
  const sqlite = await (sqliteModule ??= import("node:sqlite").catch(() => null));
  if (!sqlite) return records;

  const updated = records.slice();
  for (const [id, jobs] of conversations) {
    const filePath = path.join(directory, `${id}.db`);
    onSourceFile?.(filePath);
    onSourceFile?.(`${filePath}-wal`);
    if (!existsSync(filePath)) continue;
    let db;
    try {
      db = new sqlite.DatabaseSync(filePath, { readOnly: true });
      const lookup = db.prepare(`
        SELECT step_payload FROM steps WHERE idx = ? AND step_type = 132
          AND step_format = 0 AND length(step_payload) <= ?
      `);
      for (const job of jobs) {
        try {
          const payload = lookup.get(job.step, maxStepBytes)?.step_payload;
          const item = payload && fileDetailItem(payload, job, outputLimit);
          if (item) {
            const record = records[job.index];
            updated[job.index] = { ...record, event: { ...record.event, item } };
          }
        } catch {
          // A missing, incomplete, or unrecognized step leaves its summary intact.
        }
      }
    } catch {
      // The CLI can be writing or switching its local database during a refresh.
    } finally {
      db?.close();
    }
  }
  return updated;
}

function fileDetailItem(payload, { item, file, read }, limit) {
  // The CLI projects only a summary onto stdout. The saved generic tool step
  // retains the original result text and the typed ReadFile/FileEdit payload.
  const generic = message(message(payload).get(140));
  const output = message(generic.get(2));
  const result = message(output.get(6));
  const schema = utf8(result.get(1));
  const detail = message(result.get(2));
  if (read && schema === "type.googleapis.com/exa.cortex.core.tools.ReadFile" &&
      utf8(detail.get(3)) === file) {
    const text = utf8(output.get(1)).replace(/^(?:(?:Created|Completed) At: [^\r\n]*\r?\n)+/, "");
    if (!text) return null;
    const start = detail.get(4);
    const end = detail.get(5);
    return {
      ...item,
      ...(start > 0 && end >= start ? { line_range: { start, end } } : {}),
      result: limitText(text, limit),
    };
  }
  if (read || schema !== "type.googleapis.com/exa.cortex.core.tools.FileEdit" ||
      utf8(detail.get(2)) !== file) return null;

  const kind = detail.get(1) === 1 ? "add" : "update";
  const diff = renderDiff(detail.get(3));
  if (!diff) return null;
  const change = { ...item.changes?.[0], path: file, kind, diff: limitText(diff, limit) };
  return {
    id: item.id, type: "file_change", status: item.status,
    ...(item.duration_ms != null ? { duration_ms: item.duration_ms } : {}),
    changes: [change],
  };
}

function renderDiff(payload) {
  const diff = message(payload);
  const prefixes = { 1: "+", 2: "-", 3: " " };
  let oldOffset = diff.get(1) ?? 0;
  let newOffset = oldOffset;
  const rows = [];
  const windows = [];
  for (const [field, value] of protoFields(diff.get(3))) {
    if (field !== 3) continue;
    const row = message(value);
    const prefix = prefixes[row.get(2)];
    if (!prefix) return "";
    const index = rows.length;
    rows.push({ line: prefix + utf8(row.get(1)), oldOffset, newOffset });
    if (prefix !== "+") oldOffset += 1;
    if (prefix !== "-") newOffset += 1;
    if (prefix !== " ") {
      const start = Math.max(0, index - 3);
      const end = index + 4;
      if (windows.length && start <= windows.at(-1).end) windows.at(-1).end = end;
      else windows.push({ start, end });
    }
  }
  return windows.map(({ start, end }) => {
    const first = rows[start];
    const after = rows[end] ?? { oldOffset, newOffset };
    const oldLines = after.oldOffset - first.oldOffset;
    const newLines = after.newOffset - first.newOffset;
    const oldStart = first.oldOffset + (oldLines ? 1 : 0);
    const newStart = first.newOffset + (newLines ? 1 : 0);
    return [
      `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`,
      ...rows.slice(start, end).map((row) => row.line),
    ].join("\n");
  }).join("\n");
}

function limitText(text, limit) {
  return limit > 0 && text.length > limit
    ? `${text.slice(0, limit)}\n[truncated by Ralph]` : text;
}

function utf8(value) {
  return value instanceof Uint8Array ? decoder.decode(value) : "";
}

function message(value) {
  return new Map(protoFields(value));
}

function* protoFields(bytes) {
  if (!(bytes instanceof Uint8Array)) return;
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift < 70 && offset < bytes.length; shift += 7) {
      const byte = bytes[offset++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error("Invalid AGY protobuf varint");
  };
  while (offset < bytes.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) {
      yield [field, varint()];
      continue;
    }
    const length = wire === 2 ? varint() : wire === 1 ? 8 : wire === 5 ? 4 : -1;
    if (length < 0 || length > bytes.length - offset) throw new Error("Invalid AGY protobuf field");
    if (wire === 2) yield [field, bytes.subarray(offset, offset + length)];
    offset += length;
  }
}
