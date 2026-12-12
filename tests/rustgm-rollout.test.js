import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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

test("RustGM requalification repairs only broken stages and resumes verification across a restart", t => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "ralph-rustgm-rollout-"));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const config = JSON.parse(python(`print(json.dumps(config_for("v1sol", pathlib.Path(sys.argv[2]),
    {"source_commit": "src", "backend_lock_sha256": "pin"}, "export", "scaffold")))`, work));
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
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture");
  git("init", "--bare", "-q", file("remote.git"));
  git("remote", "add", "origin", file("remote.git"));
  git("push", "-qu", "origin", "HEAD");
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
fs.writeFileSync("${work}/fixed-" + state.activeStage, "ok");
const emit = record => process.stdout.write(JSON.stringify(record) + "\\n");
emit({ type: "driver.started", sessionId: "fixture" });
emit({ type: "model.start" });
emit({ type: "model.content", block: { text: "done" } });
emit({ type: "model.complete" });
emit({ type: "driver.completed", usage: { inputTokens: 1, outputTokens: 1 } });
`);
  Object.assign(config, { model: "fake", provider: "strands", loopGoalsEnabled: false,
    stopAfterStage: "pa3", sessionIsolation: false, resourceLimits: false, strandsPath: runner });
  const run = maxTurns => {
    fs.writeFileSync(file("v1sol.config.json"), JSON.stringify({ ...config, maxTurns }));
    const result = spawnSync(process.execPath, [path.join(root, "ralph.js")], {
      cwd: root, encoding: "utf8", timeout: 30000,
      env: { ...process.env, HOME: work, RALPH_CONFIG: file("v1sol.config.json"), RALPH_RESOURCE_LIMITS: "0" },
    });
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const first = run(4);
  assert.match(first.output, /Repairing pa1 before repeating verify for pa3/);
  assert.equal(state().pendingVerification, "pa3", first.output);
  assert.equal(state().activePhase, "audit");
  const second = run(12);
  assert.equal(second.status, 0, second.output);
  assert.equal(state().activeStage, "pa4", second.output);
  assert.equal(state().activePhase, "implement");
  assert.equal(state().pendingVerification, null);
  assert.equal(fs.readFileSync(file("turns"), "utf8"), "pa1 implement\npa1 audit\npa2 implement\npa2 audit\n");
  assert.deepEqual(fs.readFileSync(file("checks"), "utf8").split("\n").filter(x => x.startsWith("through")),
    ["through pa3", "through pa3", "through pa3"]);
});
