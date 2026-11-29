import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const adapter = fileURLToPath(new URL("../scripts/rustgm-check.py", import.meta.url));

function stageFixture(t, stage, cases, lines, exitCode = 0) {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "ralph-rustgm-check-"));
  t.after(() => fs.rmSync(workdir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(workdir, "export.json"), JSON.stringify({ cases: { [stage]: cases } }));
  fs.writeFileSync(path.join(workdir, "Makefile"), "all:\n\t@true\n");
  fs.mkdirSync(path.join(workdir, stage));
  const rules = ["test:", ...lines.map(line => `\t@echo '${line}'`), `\t@exit ${exitCode}`];
  fs.writeFileSync(path.join(workdir, stage, "Makefile"), rules.join("\n") + "\n");
  return spawnSync("python3", [adapter, "stage", stage], { cwd: workdir, encoding: "utf8" });
}

test("RustGM reports fixture failures once and retains the full denominator", t => {
  const result = stageFixture(t, "pa1", 2, [
    "pa1/tests/first.rs: PASS (1/1)",
    "pa1/tests/second.rs: FAIL (0/1)",
    "pa1: 1/2",
  ], 1);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /second\.rs: ERROR: RustGM case failed/);
  assert.deepEqual(result.stdout.match(/^.+: FAIL \(.*\)$/gm), ["pa1/course: FAIL (1/2)"]);
  assert.match(result.stdout, /TEST SUMMARY: 1 \/ 2 TESTS PASSED/);
});

test("RustGM counts a consumer suite that fails its ancillary checks as incomplete", t => {
  const result = stageFixture(t, "pa35", 2, ["pa35: 2/2 consumers passed in 0.1s"], 1);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /pa35\/course: FAIL \(2\/3\)/);
});

test("RustGM PA37 acceptance requires byte-identity and final success evidence", t => {
  const partial = stageFixture(t, "pa37", 5, ["PA37: PASS in 0.1s"]);
  assert.equal(partial.status, 1, partial.stderr);
  assert.match(partial.stdout, /pa37\/course: FAIL \(0\/1\)/);
  const complete = stageFixture(t, "pa37", 5, ["MATCH rustgm: fixture", "PA37: PASS in 0.1s"]);
  assert.equal(complete.status, 0, complete.stderr);
  assert.match(complete.stdout, /ALL TESTS PASSED SUCCESSFULLY! \(1\/1\)/);
});

test("RustGM allows content corrections to pinned reference sidecars", t => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "ralph-rustgm-references-"));
  t.after(() => fs.rmSync(workdir, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: workdir, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  const sidecars = ["kept.rs.ref", "kept.rs.ref.stderr", "kept.rs.ref.exit_status"];
  const other = ["deleted.rs.ref", "linked.rs.ref", "mode.rs.ref", "case.rs", "manifest.json"];
  const folder = path.join(workdir, "pa13", "tests");
  const write = (name, value) => fs.writeFileSync(path.join(folder, name), value);
  fs.mkdirSync(folder, { recursive: true });
  git("init", "-q");
  for (const name of [...sidecars, ...other]) write(name, "original\n");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "Pin course files");
  for (const name of [...sidecars, "case.rs", "manifest.json", "new.rs.ref"]) write(name, "changed\n");
  fs.unlinkSync(path.join(folder, "deleted.rs.ref"));
  fs.unlinkSync(path.join(folder, "linked.rs.ref"));
  fs.symlinkSync("kept.rs.ref", path.join(folder, "linked.rs.ref"));
  fs.chmodSync(path.join(folder, "mode.rs.ref"), 0o755);

  const script = [
    "import json, runpy, sys",
    "adapter = runpy.run_path(sys.argv[1])",
    'references = adapter["editable_references"]("HEAD", sys.argv[2:])',
    "print(json.dumps(sorted(references)))",
  ].join("\n");
  const names = [...sidecars, ...other, "new.rs.ref"].map(name => `pa13/tests/${name}`);
  const result = spawnSync("python3", ["-c", script, adapter, ...names], { cwd: workdir, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), sidecars.map(name => `pa13/tests/${name}`).sort());
});
