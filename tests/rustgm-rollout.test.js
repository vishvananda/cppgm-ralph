import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Hang guard for a full Ralph run. The suite starts dozens of these at once,
// so keep it far above the few seconds a run takes on an idle machine.
const RALPH_RUN_TIMEOUT_MS = 120_000;

const root = fileURLToPath(new URL("../", import.meta.url));
const installer = path.join(root, "scripts/configure-rustgm-v1.py");
function python(code, ...args) {
  return execFileSync("python3", ["-c", `import runpy,sys,json,pathlib
globals().update(runpy.run_path(sys.argv[1]))
${code}`, installer, ...args], { encoding: "utf8", stdio: "pipe" });
}

test("RustGM upgrade requalifies the last completed stage with fresh progress", () => {
  const upgrade = state => JSON.parse(python("print(json.dumps(upgrade_state(json.loads(sys.argv[2]))))", JSON.stringify(state)));
  const past = { turnsCompleted: 325, threadId: "prior", lastExitCode: 0,
    lastTestStatus: { passingThrough: "pa37", allTestsPassed: true } };
  const completed = upgrade(past);
  assert.equal(completed.activeStage, "pa37");
  assert.equal(completed.activePhase, "format");
  assert.equal(completed.lastTestStatus, null);
  assert.equal(completed.turnsCompleted, 325);
  assert.equal(completed.threadId, "prior");
  const active = upgrade({ ...past, activeStage: "pa33", pendingCheckpoint: { achievedPassed: 10 } });
  assert.equal(active.activeStage, "pa32");
  assert.equal(active.pendingCheckpoint, null);
  assert.throws(() => upgrade({ ...past, activeTurn: { turnNumber: 326 } }), /interrupted turn/);
});

function rolloutFixture(t) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "ralph-rustgm-rollout-"));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const config = JSON.parse(python(`print(json.dumps(config_for("v1sol", pathlib.Path(sys.argv[2]),
    {"source_commit": "src", "backend_lock_sha256": "pin", "cases": {f"pa{n}": 1 for n in range(1,46)}}, "export", "scaffold")))`, work));
  assert.equal(config.stopAfterStage, "pa45");
  assert.equal(config.sourceRelease.requiredThrough, "pa45");
  assert.match(config.checks.fileAudit.command, /audit scaffold --rustfmt$/);
  assert.ok(config.phases.every(phase => phase.checks.includes("fileAudit")));
  const cwd = config.workdir;
  const file = name => path.join(work, name);
  for (let i = 1; i <= 4; ++i) {
    fs.mkdirSync(path.join(cwd, "pa" + i), { recursive: true });
    fs.writeFileSync(path.join(cwd, "pa" + i, "README.md"), "test");
  }
  const git = (...args) => execFileSync("git", args, { cwd });
  fs.mkdirSync(path.join(cwd, "scripts"));
  fs.writeFileSync(path.join(cwd, "scripts/storage.py"), "def minimum_reserve(): return 40.0\n");
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture");
  git("init", "--bare", "-q", file("remote.git"));
  git("remote", "add", "origin", file("remote.git"));
  git("push", "-qu", "origin", "HEAD");
  const base = git("rev-parse", "HEAD").toString().trim();
  for (const template of ["repairAudit", "repairAudit-goal", "audit", "audit-goal"]) {
    fs.copyFileSync(path.join(root, "examples/rustgm-v1", template + ".md"), file("v1sol." + template + ".md"));
  }
  const stateDir = path.join(config.stateBaseDir, "v1sol-fake-xhigh");
  fs.mkdirSync(stateDir, { recursive: true });
  const statePath = path.join(stateDir, "state.json");
  fs.writeFileSync(statePath, JSON.stringify({ activeStage: "pa3", activePhase: "format", turnsCompleted: 3 }));
  const state = () => JSON.parse(fs.readFileSync(statePath));
  const check = file("check.sh");
  fs.writeFileSync(check, `#!/bin/bash
set -eu
cd "${work}"
echo "$@" >> checks
if [[ "$1" == prior || "$1" == audit ]]; then exit 0; fi
if [[ -f blocked ]]; then
  echo "===== pa1 ====="
  echo "pa1/course: running 49 tests"
  echo "RustGM storage blocked pa1/host-tools: 33.90 GiB free, 40 GiB required"
  exit 75
fi
n=${"${2#pa}"}
i=$n
if [[ "$1" == through ]]; then i=1; fi
total=0
for ((;i<=n;i++)); do
  echo "===== pa$i ====="
  echo "pa$i/course: running 1 tests"
  if [[ "$i" -le 2 && ! -f "fixed-pa$i" ]]; then
    echo "pa$i/course: FAIL (0/1)"
    echo "===== TEST SUMMARY: $total / $((total+1)) TESTS PASSED ====="
    exit 1
  fi
  echo "pa$i/course: PASS (1/1)"
  total=$((total+1))
done
echo "===== ALL TESTS PASSED SUCCESSFULLY! ($total/$total) ====="
`, { mode: 0o755 });
  for (const entry of Object.values(config.checks)) {
    entry.command = entry.command.replace(/^python3 .*rustgm-check.py/, check);
  }
  const runner = file("runner.mjs");
  fs.writeFileSync(runner, `import fs from "node:fs";
const state = JSON.parse(fs.readFileSync("${statePath}"));
fs.appendFileSync("${file("turns")}", state.activeStage + " " + state.activePhase + "\\n");
if (state.activeTurn.storageBlocked) {
  fs.unlinkSync("${file("blocked")}");
} else {
  fs.writeFileSync("${work}/fixed-" + state.activeStage, "ok");
}
const emit = record => process.stdout.write(JSON.stringify(record) + "\\n");
emit({ type: "driver.started", sessionId: "fixture" });
emit({ type: "model.start" });
emit({ type: "model.content", block: { text: "done" } });
emit({ type: "model.complete" });
emit({ type: "driver.completed", usage: { inputTokens: 1, outputTokens: 1 } });
`);
  Object.assign(config, { model: "fake", provider: "strands", loopGoalsEnabled: true,
    stopAfterStage: "pa4", sessionIsolation: false, resourceLimits: false, strandsPath: runner });
  const run = maxTurns => {
    fs.writeFileSync(file("v1sol.config.json"), JSON.stringify({ ...config, maxTurns }));
    const result = spawnSync(process.execPath, [path.join(root, "ralph.js")], {
      cwd: root, encoding: "utf8", timeout: RALPH_RUN_TIMEOUT_MS,
      env: { ...process.env, HOME: work, RALPH_CONFIG: file("v1sol.config.json"), RALPH_RESOURCE_LIMITS: "0" },
    });
    return { status: result.status, output: result.stdout + result.stderr };
  };
  return { run, state, file, stateDir, base, statePath };
}

test("RustGM requalification repairs only broken stages and resumes verification across a restart", t => {
  const { run, state, file, stateDir, base, statePath } = rolloutFixture(t);
  const queued = run(3);
  assert.match(queued.output, /Repairing pa1 before repeating verify for pa3/);
  assert.equal(state().repairBase, base);
  // Simulate a stop at repair-required under the previous runner.
  const legacy = state();
  delete legacy.repairBase;
  fs.writeFileSync(statePath, JSON.stringify(legacy));
  const first = run(4);
  assert.equal(state().pendingVerification, "pa3", first.output);
  assert.equal(state().activePhase, "repairAudit");
  assert.equal(state().repairBase, base);
  const second = run(12);
  assert.equal(second.status, 0, second.output);
  assert.equal(state().activeStage, null, second.output);
  assert.equal(state().pendingVerification, null);
  assert.equal(state().repairBase, null);
  assert.equal(fs.readFileSync(file("turns"), "utf8"),
    "pa1 implement\npa1 repairAudit\npa2 implement\npa2 repairAudit\npa4 audit\n");
  const events = fs.readFileSync(path.join(stateDir, "events", "run.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const prompts = events.filter(e => e.eventType === "ralph.prompt").map(e => e.event.prompt);
  const goals = events.filter(e => e.eventType === "ralph.goal" && e.event.action === "set").map(e => e.event.goal.objective);
  for (const index of [1, 3]) {
    for (const text of [prompts[index], goals[index]]) {
      assert.ok(text.includes(base), text);
      const review = text.replace(/\s+/g, " ");
      assert.match(review, /Ralph alone runs the full ladder through `pa3` after handoff/);
      assert.match(review, /demonstrated regression caused by the repair in behavior or required output/);
      assert.match(review, /Preserve exact IDs and ordering where required/);
      assert.match(review, /Recording incidental numbering differences .*unrelated pre-existing issues is sufficient/);
      assert.match(review, /Only if the repair changed a reference sidecar/);
      assert.match(review, /Unchanged references need no justification/);
      assert.doesNotMatch(text, /Resolve known\s+in-scope defects/);
    }
  }
  assert.match(prompts.at(-1), /Independently close RustGM `pa4`/);
  assert.match(goals.at(-1), /Resolve known\s+in-scope defects/);
  assert.deepEqual(events.filter(e => e.eventType === "ralph.phase-status" && e.event.action === "turn-start")
    .map(e => e.event.phaseStatus.repairFor), ["pa3", "pa3", "pa3", "pa3", undefined]);
  assert.deepEqual(fs.readFileSync(file("checks"), "utf8").split("\n").filter(x => x.startsWith("through")),
    ["through pa3", "through pa3", "through pa3", "through pa4"]);
});

test("RustGM storage cleanup retries verification at the same target without a repair audit", t => {
  const { run, state, file, stateDir } = rolloutFixture(t);
  for (const name of ["blocked", "fixed-pa1", "fixed-pa2"]) fs.writeFileSync(file(name), "");
  const first = run(4);
  assert.doesNotMatch(first.output, /Repairing pa1|0\/49/);
  assert.equal(state().activeStage, "pa4", first.output);
  assert.equal(state().pendingVerification, null);
  assert.equal(state().activePhase, "audit");
  const second = run(6);
  assert.equal(second.status, 0, second.output);
  assert.equal(fs.readFileSync(file("turns"), "utf8"), "pa3 verify\npa4 audit\n");
  assert.deepEqual(fs.readFileSync(file("checks"), "utf8").split("\n").filter(x => x.startsWith("through")),
    ["through pa3", "through pa3", "through pa4"]);
  const events = fs.readFileSync(path.join(stateDir, "events/run.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  const blocked = events.find(e => e.event.phaseStatus?.storageBlocked).event.phaseStatus;
  assert.equal(blocked.testStatus.failingStage, null);
  assert.equal(blocked.testStatus.testsTotal, 0);
  assert.deepEqual(blocked.testStatus.stages, []);
  const prompts = events.filter(e => e.eventType === "ralph.prompt").map(e => e.event.prompt);
  const goals = events.filter(e => e.eventType === "ralph.goal" && e.event.action === "set").map(e => e.event.goal.objective);
  for (const [cleanup, audit] of [prompts, goals]) {
    assert.match(cleanup, /storage cleanup only/);
    assert.match(cleanup, /33.90 GiB free, 40 GiB required/);
    assert.doesNotMatch(audit, /storage cleanup only/);
    assert.match(cleanup, /grader requires 40 GiB free/);
    assert.match(cleanup, /started with \d+\.\d+ GiB free/);
  }
  // Storage guidance rides in every turn prompt; the graded goal carries it
  // only when storage recovery is the task.
  assert.match(prompts[1], /grader requires 40 GiB free/);
  assert.match(prompts[1], /python3 scripts\/storage.py check/);
  assert.doesNotMatch(goals[1], /grader requires/);
});

test("A blocked optional progress gate preserves the original pending repair and checkpoint", t => {
  const { run, state, file, stateDir, statePath, base } = rolloutFixture(t);
  const baseline = { targetStage: "pa1", failingStage: "pa1", exitCode: 1,
    stages: [{ name: "pa1", passed: 25, total: 49, status: "fail" }] };
  const checkpoint = { phase: "implement", stage: "pa1", subset: null, baselinePassed: 25,
    achievedPassed: 28, total: 49, createdTurnNumber: 3, updatedTurnNumber: 3 };
  fs.writeFileSync(statePath, JSON.stringify({
    activeStage: "pa1", activePhase: "implement", pendingVerification: "pa3", repairBase: base,
    lastTestStatus: baseline, pendingCheckpoint: checkpoint, turnsCompleted: 3,
  }));
  fs.writeFileSync(file("blocked"), "");
  fs.writeFileSync(path.join(stateDir, "stop-after-turn"), "");
  const stopped = run(5);
  assert.equal(stopped.status, 0, stopped.output);
  assert.match(stopped.output, /stageTests blocked/);
  assert.equal(state().lastExitCode, 75);
  assert.equal(state().pendingVerification, "pa3");
  assert.equal(state().repairBase, base);
  assert.deepEqual(state().lastTestStatus, baseline);
  assert.deepEqual(state().pendingCheckpoint, checkpoint);
  assert.equal(state().phaseAttempted, false);
  assert.equal(fs.existsSync(file("turns")), false);
});

test("RustGM release selection preserves old grades and validates the reordered course", () => {
  const result = python(`
def release(reordered, cargo):
    count = 46 if cargo else 45
    cases = {f"pa{n}": 1 for n in range(1,count+1)}
    stages = {n: dict(ordinary=["text"],full=["text"]) for n in cases}
    if not reordered:
        stages["pa37"]=dict(ordinary=[],full=["self-hosting"],gates={"self-hosting": dict(ladder="pa1-pa24")})
    if cargo:
        stages[cargo]=dict(full=["cargo"],ordinary=["cargo"])
    cap="pa46" if reordered else "pa45"
    labels=[f"{k}:{n}" for n,s in stages.items() for k in s["ordinary"]]
    stages[cap].update(full=["text","self-hosting"],gates={"self-hosting":dict(ladder="complete",ladder_checks=labels)})
    return dict(source_commit="src",backend_lock_sha256="pin",cases=cases,
                verification=dict(schema=1,driver="scripts/verify_assignment.py",stages=stages))
for current,cargo in ((False,None),(False,"pa46"),(True,"pa45")):
    r = release(current,cargo)
    assert validate_course(r)==("pa46" if current else "pa45")
    cfg = config_for("v1opus",Path("."),r,"export","scaffold")
    assert cfg["stopAfterStage"]==cfg["sourceRelease"]["requiredThrough"]==("pa46" if cargo else "pa45")
r["verification"]["stages"]["pa46"]["gates"]["self-hosting"]["ladder_checks"].remove("cargo:pa45")
try: validate_course(r)
except ValueError: pass
else: raise AssertionError("missing Cargo")
for previous,expected in ((34,34),(36,34),(37,34),(38,38),(45,45),(46,45)):
    state=dict(lastExitCode=0,lastTestStatus=dict(allTestsPassed=True,passingThrough=f"pa{previous}"))
    assert upgrade_state(state,count=46,reordered=True)["activeStage"]==f"pa{expected}"
print("ok")`);
  assert.equal(result.trim(), "ok");
});
