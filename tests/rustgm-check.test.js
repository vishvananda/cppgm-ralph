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

function verificationFixture(t, reordered = false) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ralph-rustgm-verification-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const write = (file, content) => fs.writeFileSync(path.join(cwd, file), content);
  const cases = {};
  const stages = {};
  for (let id = 1; id <= (reordered ? 46 : 45); ++id) {
    const pa = "pa" + id;
    const moved = {36: ["host-tools"], 37: ["consumers"], 45: ["cargo"], 46: ["text", "hosted", "self-hosting"]};
    const full = (reordered && moved[id]) || (({
      32: ["consumers"], 33: ["consumers"], 34: ["text", "driver"], 35: ["consumers"],
      36: ["consumers"], 37: ["self-hosting"], 38: ["host-tools"], 39: ["host-tools"],
      40: ["text", "native"], 41: ["text", "native"], 42: ["text", "targets", "hosted"],
      43: ["text", "hosted"], 44: ["text", "hosted", "source-transport"],
      45: ["text", "hosted", "self-hosting"],
    })[id] ?? ["text"]);
    cases[pa] = id === 38 ? 46 : 2;
    const gates = Object.fromEntries(full.map(key => [key, { count: id === 38 ? 49 : 2 }]));
    if (gates["self-hosting"]) {
      const early = id === 37;
      Object.assign(gates["self-hosting"], { ladder: early ? "pa1-pa24" : "complete",
        ladder_checks: Array.from({ length: early ? 24 : 62 }, (_, i) => "text:pa" + (i + 1)) });
    }
    stages[pa] = { full, ordinary: full.filter(g => g !== "self-hosting"), gates };
  }
  const driver = "scripts/verify_assignment.py";
  write("export.json", JSON.stringify({ cases, source_commit: "export", verification: { schema: 1, driver, stages } }));
  write("Makefile", "all:\n\t@true\n");
  fs.mkdirSync(path.join(cwd, "scripts"));
  write("scripts/storage.py", `import os
def minimum_reserve(): return float(os.environ.get("FIXTURE_RESERVE","0"))
`);
  fs.mkdirSync(path.join(cwd, "obj/student/release"), { recursive: true });
  write("obj/student/release/rustgm", "seed");
  write(driver, `import hashlib,json,sys,os
from pathlib import Path
args=sys.argv
def arg(key):return args[args.index("--"+key)+1]
stage=args[1]
mode=arg("mode")
assert arg("artifact")=="lowir"
bad=os.environ.get("BAD","")
plan=json.loads(Path("export.json").read_text())["verification"]["stages"][stage]
full=plan["full"]
gates=[arg("gate")] if "--gate" in args else plan[mode]
seed=hashlib.sha256(Path(arg("app")).read_bytes()).hexdigest()
rows=[]
for gate in gates:
 with open("calls","a") as f:print(stage,gate,mode,file=f)
 failed=bad in (gate,stage)
 row=dict(gate=gate,status=int(failed),passed=not failed,failures=[],count=plan["gates"][gate]["count"],scope="filtered" if bad=="filtered" else "full")
 if failed and gate in ("text","host-tools"):row["failures"]=[{"case":"first","errors":["mismatch"]}]
 if bad in ("guard","missing-receipt","real-failure") and gate=="host-tools":
  row.update(passed=False,status=1,error="expected one fresh grader receipt")
  if bad!="missing-receipt":
   row["diagnostic"]="storage: Only 33.9 GiB free; 40 GiB required. Run make tidy first.\\n"
  if bad=="real-failure":row["failures"]=[{"case":"actual","errors":["mismatch"]}]
 if gate=="self-hosting":
  if failed:
   row["failures"]=[dict(check="host-tools:pa39",cases=["expansions/derive-as-attribute",
    "expansions/helper-without-derive","programs/helper-scope"],log="obj/pa45/host-tools-pa39")] if stage=="pa45" else [
     dict(check="text:pa12",cases=[],log="obj/pa37/text-pa12")]
  row["stages"]=dict(stage=stage,passed=True,stage0_sha256=seed,artifact="lowir",optimization=3,
   stage1={"reused":True},stage2={"reused":True},ladder=dict(passed=True,through=23 if bad=="short" else 24),
   full_ladder=dict(passed=True,total=61 if bad=="short" else 62),comparison=dict(bringup_records=0,outputs={"object":{"sha256":"o"}},linked_compiler={"sha256":"l"}),
   negative_controls=dict(perturbed_stage2_rejected=True,bringup_record_rejected=bad!="controls"))
  if stage=="pa46":row["stages"]["scope"]="bootstrap" if bad=="bootstrap" else "complete"
 rows.append(row)
ok=all(r["passed"] for r in rows)
report=dict(schema=1,mode=mode,stage=stage,required=full,selected=gates,deferred=[g for g in full if g not in gates],
 source_commit="export",app=arg("app"),app_sha256="old" if bad=="stale" else seed,passed=ok,evidence="test",
 gates=rows[:-1] if bad=="missing" else rows,exit_status=int(not ok),accepted=ok and mode=="full" and bad!="partial")
Path(arg("json-out")).write_text(json.dumps(report))
sys.exit(int(not ok))
`);
  return (mode, stage, bad = "", reserve = "0") => {
    write("calls", "");
    const result = spawnSync("python3", [adapter, mode, stage], { cwd, encoding: "utf8",
      env: { ...process.env, BAD: bad, FIXTURE_RESERVE: reserve } });
    return { code: result.status, output: result.stdout + result.stderr,
      calls: fs.readFileSync(path.join(cwd, "calls"), "utf8") };
  };
}

test("RustGM reports stage 1 ladder failures under the owning assignment and counts the gate once", t => {
  const run = verificationFixture(t);
  const final = run("stage", "pa45", "self-hosting");
  assert.equal(final.code, 1, final.output);
  assert.match(final.output, /pa45\/self-hosting: ERROR: stage 1 host-tools:pa39 failed/);
  assert.match(final.output, /expansions\/derive-as-attribute, expansions\/helper-without-derive, programs\/helper-scope/);
  assert.match(final.output, /log obj\/pa45\/host-tools-pa39/);
  assert.match(final.output, /pa45\/course: FAIL \(3\/4\)/);
  assert.match(final.output, /3 \/ 4 TESTS PASSED/);
  assert.doesNotMatch(final.output, /RustGM check failed|^pa39\//m);
  const early = run("stage", "pa37", "self-hosting");
  assert.equal(early.code, 1, early.output);
  assert.match(early.output, /pa37\/self-hosting: ERROR: stage 1 text:pa12 failed \(log obj\/pa37\/text-pa12\)/);
  assert.match(early.output, /0 \/ 1 TESTS PASSED/);
});

test("RustGM guard refusal is ungraded even when receipt validation masks the diagnostic", t => {
  const run = verificationFixture(t);
  const result = run("stage", "pa38", "guard");
  assert.equal(result.code, 75, result.output);
  assert.match(result.output, /RustGM storage blocked pa38\/host-tools: 33\.90 GiB free, 40 GiB required/);
  assert.doesNotMatch(result.output, /0\/49|TEST SUMMARY|FAIL/);
  for (const bad of ["missing-receipt", "real-failure"]) {
    const failure = run("stage", "pa38", bad);
    assert.equal(failure.code, 1);
    assert.doesNotMatch(failure.output, /RustGM storage blocked/);
  }
});

test("RustGM checks the pinned reserve before a guarded ladder and leaves text checks alone", t => {
  const run = verificationFixture(t);
  const blocked = run("through", "pa44", "", "999999");
  assert.equal(blocked.code, 75, blocked.output);
  assert.match(blocked.output, /pa38\/host-tools: .*999999 GiB required/);
  assert.equal(blocked.calls, "");
  assert.equal(run("stage", "pa1", "", "999999").code, 0);
  assert.equal(run("prior", "pa44", "", "999999").code, 0);
});

test("RustGM prior at PA45 exercises every earlier text suite and explicitly defers heavy checks", t => {
  const run = verificationFixture(t);
  const quick = run("prior", "pa45");
  assert.equal(quick.code, 0, quick.output);
  assert.equal(quick.calls.trim().split("\n").length, 37);
  assert.doesNotMatch(quick.calls, /consumers|hosted|self-hosting|host-tools|driver|native|pa45/);
  assert.match(quick.calls, /pa34 text progress/);
  assert.match(quick.calls, /pa44 text progress/);
  assert.doesNotMatch(quick.output, /ALL TESTS PASSED SUCCESSFULLY/);
  assert.match(quick.output, /Deferred to verification/);
  const full = run("through", "pa45");
  assert.equal(full.code, 0, full.output);
  assert.match(full.calls, /pa37 self-hosting full/);
  assert.match(full.calls, /pa43 hosted full/);
  assert.match(full.calls, /pa44 source-transport full/);
  assert.match(full.calls, /pa45 self-hosting full/);
});

test("RustGM uses gate counts, keeps partial progress and rejects stale or incomplete evidence", t => {
  const run = verificationFixture(t);
  assert.match(run("progress", "pa38", "host-tools").output, /FAIL \(48\/49\)/);
  assert.match(run("stage", "pa43", "hosted").output, /FAIL \(2\/3\)/);
  assert.match(run("stage", "pa32", "consumers").output, /FAIL \(2\/3\)/);
  for (const bad of ["stale", "filtered", "missing", "partial"]) {
    assert.equal(run("stage", "pa39", bad).code, 1, bad);
  }
  assert.equal(run("stage", "pa37", "short").code, 1);
  assert.equal(run("stage", "pa45", "controls").code, 1);
  const ordinary = run("progress", "pa45");
  assert.equal(ordinary.code, 0, ordinary.output);
  assert.doesNotMatch(ordinary.calls, /self-hosting/);
  assert.match(ordinary.output, /deferred to full verification: self-hosting/);
  assert.match(run("stage", "pa45").output, /stage2 reused/);
  const scan = run("scan", "pa3", "pa1");
  assert.equal(scan.code, 1);
  assert.match(scan.output, /5 \/ 6 TESTS PASSED/);
  assert.doesNotMatch(run("through", "pa3", "pa1").calls, /pa2/);
});

test("RustGM requires pinned rustfmt on all compiler sources before sizing and leaves fixtures alone", t => {
  if (spawnSync("rustup", ["which", "--toolchain", "1.98.0", "rustfmt"]).status !== 0) {
    t.skip("RustGM pinned toolchain unavailable");
    return;
  }
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ralph-rustgm-fmt-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const file = name => path.join(cwd, name);
  const run = (...args) => spawnSync("python3", [adapter, ...args], { cwd, encoding: "utf8" });
  fs.mkdirSync(file("src"));
  fs.mkdirSync(file("student.tests"));
  const packed = "fn packed(){let n=42;}\n";
  fs.writeFileSync(file("student.tests/fixture.rs"), packed);
  fs.writeFileSync(file("src/main.rs"), '#[path = "../student.tests/fixture.rs"]\nmod test;\nfn main() {}\n');
  fs.writeFileSync(file("src/unreferenced.rs"), packed);
  fs.writeFileSync(file("rustfmt.toml"), "hard_tabs = true\n");
  for (const args of [["init", "-q"], ["add", "."],
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "test"]]) {
    assert.equal(spawnSync("git", args, { cwd }).status, 0);
  }
  const failed = run("audit", "HEAD", "--rustfmt");
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stdout, /unreferenced\.rs/);
  assert.doesNotMatch(failed.stdout, /source size audit/);
  assert.equal(fs.readFileSync(file("src/unreferenced.rs"), "utf8"), packed);
  const formatted = run("fmt");
  assert.equal(formatted.status, 0, formatted.stderr);
  assert.equal(fs.readFileSync(file("src/unreferenced.rs"), "utf8"), "fn packed() {\n    let n = 42;\n}\n");
  assert.equal(fs.readFileSync(file("student.tests/fixture.rs"), "utf8"), packed);
  assert.equal(run("fmt", "--check").status, 0);
});

test("RustGM cumulative verification defers the only self-host until full PA46", t => {
  const run = verificationFixture(t, true);
  const through = run("through", "pa46");
  assert.equal(through.code, 0, through.output);
  assert.match(through.calls, /pa36 host-tools full/);
  assert.match(through.calls, /pa37 consumers full/);
  assert.match(through.calls, /pa45 cargo full/);
  assert.deepEqual(through.calls.match(/.*self-hosting.*/g), ["pa46 self-hosting full"]);
  const ordinary = run("progress", "pa46");
  assert.equal(ordinary.code, 0, ordinary.output);
  assert.equal(ordinary.calls, "pa46 text ordinary\npa46 hosted ordinary\n");
  assert.equal(run("stage", "pa46", "short").code, 1);
  assert.equal(run("stage", "pa46", "bootstrap").code, 1);
  assert.equal(run("stage", "pa45", "cargo").code, 1);
});
