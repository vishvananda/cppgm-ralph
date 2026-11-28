import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { addAgyFileDetails } from "../agy-file-events.js";

const conversationId = "39068e16-3ab4-4c01-bc40-98020f559c1b";
const filePath = "/fixture/main.rs";

function varint(value) {
  const bytes = [];
  while (value >= 128) {
    bytes.push((value % 128) + 128);
    value = Math.floor(value / 128);
  }
  return Buffer.from([...bytes, value]);
}

function field(number, value) {
  if (typeof value === "number") return Buffer.concat([varint(number * 8), varint(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
}

function result(schema, detail, output = "") {
  const wrapper = Buffer.concat([
    field(1, `type.googleapis.com/exa.cortex.core.tools.${schema}`),
    field(2, Buffer.concat(detail)),
  ]);
  return field(140, field(2, Buffer.concat([field(6, wrapper), field(1, output)])));
}

function editPayload(file, kind, lines) {
  const chunk = Buffer.concat(lines.map(([edit, text]) =>
    field(3, Buffer.concat([field(2, edit), field(1, text)]))));
  return result("FileEdit", [field(1, kind), field(2, file), field(3, field(3, chunk))]);
}

function call(step, tool, file = filePath) {
  return {
    threadId: conversationId,
    eventType: "item.completed",
    event: { type: "item.completed", item: {
      type: "mcp_tool_call", status: "completed", server: "agy", tool,
      id: `agy-step-${step}`, input: { path: file },
    } },
  };
}

test("AGY cards show saved file text and numbered diffs from the matching step", async (t) => {
  const sqlite = await import("node:sqlite").catch(() => null);
  if (!sqlite) return t.skip("Node SQLite unavailable");
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ralph-agy-file-events-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const databasePath = path.join(directory, `${conversationId}.db`);
  const db = new sqlite.DatabaseSync(databasePath);
  db.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_format INTEGER, step_payload BLOB)");
  const insert = db.prepare("INSERT INTO steps VALUES (?, 132, 0, ?)");
  const readText = "Showing lines 12-13 of 40\n12: let old = 1;\n13:     end";
  insert.run(1, result("ReadFile", [field(3, filePath), field(4, 12), field(5, 13)],
    `Created At: now\nCompleted At: now\n${readText}`));
  const context = Array.from({ length: 15 }, (_, number) => [3, `line ${number + 1}`]);
  insert.run(2, editPayload(filePath, 3, [
    ...context, [2, "let old = 1;"], [1, "let new = 2;"], [3, "fn main() {}"],
  ]));
  insert.run(3, editPayload("/fixture/new.rs", 1, [[1, "pub fn new() {}"]]));
  insert.run(4, Buffer.from([0x80]));
  db.close();
  const readEvent = call(1, "read_file");
  const editEvent = call(2, "edit_file");
  const addEvent = { ...call(3, "write_file"), event: { type: "item.completed", item: {
    id: "agy-step-3", type: "file_change", status: "completed",
    changes: [{ path: "/fixture/new.rs", kind: "update" }],
  } } };
  const corrupt = call(4, "edit_file");
  const wrongPath = call(1, "read_file", "/fixture/wrong.rs");
  const failed = call(2, "edit_file");
  failed.event.item.status = "failed";
  const sources = [];
  const cards = await addAgyFileDetails(
    [readEvent, editEvent, addEvent, corrupt, wrongPath, failed],
    { directory, onSourceFile: (file) => sources.push(file) },
  );
  const [read, edit, add] = cards.map(({ event }) => event.item);
  assert.deepEqual(read.line_range, { start: 12, end: 13 });
  assert.equal(read.result, readText);
  assert.equal(edit.type, "file_change");
  assert.deepEqual(edit.changes, [{
    path: filePath, kind: "update",
    diff: "@@ -13,5 +13,5 @@\n line 13\n line 14\n line 15\n-let old = 1;\n+let new = 2;\n fn main() {}",
  }]);
  assert.deepEqual(add.changes, [{
    path: "/fixture/new.rs", kind: "add", diff: "@@ -0,0 +1,1 @@\n+pub fn new() {}",
  }]);
  assert.deepEqual(cards.slice(3), [corrupt, wrongPath, failed]);
  assert.deepEqual(sources, [databasePath, `${databasePath}-wal`]);
  assert.equal((await addAgyFileDetails([readEvent], { directory, outputLimit: 10 }))[0].event.item.result,
    "Showing li\n[truncated by Ralph]");
});
