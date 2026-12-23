#!/usr/bin/env python3
"""Install the Ralph configurations and phase templates for the RustGM V1 cohort."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
TEMPLATES = ROOT / "examples" / "rustgm-v1"
PROFILES = {
    "v1sol": ("codex", "gpt-6.2-sol"),
    "v1neon": ("agy", "gemini-4-neon"),
    "v1opus": ("claude", "claude-opus-5-5"),
}


def config_for(name, work, release, assignments_revision, scaffold_revision, audit_base=None):
    provider, model = PROFILES[name]
    through = f"pa{len(release['cases'])}"
    layout = "rustgm"
    if through == "pa46":
        layout = "rustgm-capstone" if validate_course(release) == "pa46" else "rustgm-cargo"
    check = f"python3 {shlex.quote(str(ROOT / 'scripts/rustgm-check.py'))}"
    full = f"{check} through {{{{testStage}}}}"
    progress = f"{check} progress {{{{testStage}}}}"
    return {
        "name": name, "provider": provider, "model": model, "reasoningEffort": "xhigh",
        "baseDir": str(work), "workdir": str(work / name), "useExistingWorkdir": True,
        "stateBaseDir": str(work / ".ralph"), "assignmentLayout": layout,
        "initialStage": "pa1", "stopAfterStage": through, "maxTurns": 500,
        "testCommand": full,
        "checks": {
            "tests": {"command": full, "kind": "test", "primary": True, "required": True},
            "priorChecks": {"command": f"{check} prior {{{{testStage}}}}", "required": True},
            "stageTests": {"command": progress, "kind": "test",
                           "primary": True, "required": False},
            "fileAudit": {"command": f"{check} audit {audit_base or scaffold_revision} --rustfmt", "required": True},
            "stageProgress": {"command": "ralph:current-stage-progress stageTests {{testStage}}",
                              "required": True, "dependsOn": ["priorChecks"]},
            "stageProgressPreserved": {
                "command": "ralph:current-stage-progress stageTests {{testStage}} mode=preserve",
                "required": True, "dependsOn": ["priorChecks"],
            },
        },
        "phases": [
            {"name": "implement", "checkpointOnRequiredChecks": True,
             "checkpointPhase": "checkpointAudit", "checkpointPhaseEvery": 3,
             "checks": ["priorChecks", "stageTests", "fileAudit", "stageProgress"]},
            {"name": "checkpointAudit", "checkpointOnly": True, "runWhenChecksPass": True,
             "returnPhaseOnIncompletePrimary": "implement",
             "checks": ["priorChecks", "stageTests", "fileAudit", "stageProgressPreserved"]},
            {"name": "audit", "runWhenChecksPass": True, "repairPhase": "repairAudit", "checks": ["fileAudit"]},
            {"name": "repairAudit", "checkpointOnly": True, "runWhenChecksPass": True, "checks": ["fileAudit"]},
            {"name": "format", "checkpointOnly": True, "checks": ["fileAudit"]},
            {"name": "verify", "repairEarlierStages": True, "checks": ["fileAudit", "tests"]},
        ],
        "loopGoalsEnabled": True, "freshThreadPerTurn": True, "eventLogScope": "run",
        "sandboxMode": "danger-full-access", "approvalPolicy": "never",
        "networkAccessEnabled": True, "webSearchEnabled": False,
        "sessionIsolation": {
            "enabled": True, "backend": "bwrap", "readOnlyRoot": True, "privateTmp": True,
            "privateWriteDir": str(work / "private" / f"rustgm-{name}"),
            "privateWriteMaxBytes": 200 * 1024**3,
        },
        "resourceLimits": {
            "enabled": True, "backend": "systemd-run", "memoryMax": "32G",
            "memorySwapMax": "0", "oomGroup": False, "cleanupTimeoutSec": 2,
        },
        "sourceRelease": {
            "sourceRepository": "https://github.com/vishvananda/rustgm",
            "sourceRevision": release["source_commit"],
            "assignmentsRepository": "https://github.com/vishvananda/rustgm-assignments",
            "assignmentsRevision": assignments_revision, "scaffoldRevision": scaffold_revision,
            "backendLockSha256": release["backend_lock_sha256"], "requiredThrough": through,
            "auditAssignmentsRevision": assignments_revision, "auditBaseTree": audit_base or scaffold_revision,
        },
    }


def git(checkout, *args):
    return subprocess.check_output(["git", "-C", checkout, *args], text=True).strip()


def validate_course(release):
    cases = release["cases"]
    count = len(cases)
    if (count not in (45, 46) or set(cases) != {f"pa{n}" for n in range(1, count + 1)}
            or release.get("handouts_only")):
        raise ValueError("expected a complete graded RustGM export")
    plan = release.get("verification", {})
    stages = plan.get("stages", {})
    if (plan.get("schema") != 1 or plan.get("driver") != "scripts/verify_assignment.py"
            or set(stages) != set(cases)):
        raise ValueError("export does not contain complete RustGM verification metadata")
    owners = {name: spec["gates"]["self-hosting"]["ladder"]
              for name, spec in stages.items() if "self-hosting" in spec["full"]}
    legacy = {"pa37": "pa1-pa24", "pa45": "complete"}
    if owners == legacy:
        capstone = "pa45"
    elif count == 46 and owners == {"pa46": "complete"}:
        capstone = "pa46"
    else:
        raise ValueError("invalid RustGM self-hosting assignments")
    labels = stages[capstone]["gates"]["self-hosting"]["ladder_checks"]
    if len(labels) != len(set(labels)) or len(labels) != sum(len(s["ordinary"]) for s in stages.values()):
        raise ValueError("incomplete RustGM stage 1 ladder")
    if count == 46:
        cargo = "pa45" if capstone == "pa46" else "pa46"
        if stages[cargo]["full"] != ["cargo"] or f"cargo:{cargo}" not in labels:
            raise ValueError("missing Cargo grade or stage 1 Cargo coverage")
    return capstone


def validate_release(checkout, assignments, scaffold):
    """Require an independently pinned course tree with just the two approved additions."""
    if not all(re.fullmatch("[0-9a-f]{40}", sha) for sha in (assignments, scaffold)):
        raise ValueError("use full assignments and scaffold commit SHAs")
    if git(checkout, "show", "-s", "--format=%P", scaffold) != assignments:
        raise ValueError("scaffold must be based on the pinned assignments release")
    git(checkout, "merge-base", "--is-ancestor", scaffold, "HEAD")
    if set(git(checkout, "diff", "--name-only", assignments, scaffold).splitlines()) != {"AGENTS.md", "spec.md"}:
        raise ValueError("unexpected changes in scaffold")
    release = json.loads(git(checkout, "show", f"{assignments}:export.json"))
    validate_course(release)
    for name in ("AGENTS.md", "spec.md"):
        approved = {git(checkout, "hash-object", str(TEMPLATES / name))}
        if name == "spec.md" and len(release["cases"]) == 45:
            # The original PA1–45 scaffold predates the export-driven instructions.
            approved.add("78f2f4c5bb4c0eba1d36772405f75a1827b32a8b")
        if git(checkout, "rev-parse", f"{scaffold}:{name}") not in approved:
            raise ValueError(f"scaffold needs the current {name}")
    if not (checkout / "scripts/verify_assignment.py").is_file():
        raise ValueError("missing RustGM verification driver")
    if json.loads((checkout / "export.json").read_text()) != release:
        raise ValueError("checkout export.json does not match the pinned revision")
    if hashlib.sha256((checkout / "backend.lock.json").read_bytes()).hexdigest() != release["backend_lock_sha256"]:
        raise ValueError("incorrect backend pin")
    reference = json.loads((checkout / "reference.lock.json").read_text())
    if any(reference[key] != release[key] for key in ("source_commit", "backend_lock_sha256")):
        raise ValueError("incorrect reference pin")
    return release, git(checkout, "rev-parse", f"{scaffold}^{{tree}}")


def upgrade_state(state, *, count=45, reordered=False):
    """Requalify the last completed milestone before resuming the normal sequence."""
    if state.get("activeTurn") or state.get("pendingVerification") or state.get("activeSubset"):
        raise ValueError("finish the interrupted turn or repair before upgrading")
    if state.get("activeStage"):
        previous = int(state["activeStage"].removeprefix("pa")) - 1
    elif state.get("lastExitCode") == 0:
        status = state["lastTestStatus"]
        if not status.get("allTestsPassed"):
            raise ValueError("missing successful previous milestone")
        previous = int(status["passingThrough"].removeprefix("pa"))
    else:
        raise ValueError("cannot establish the previous milestone")
    if not 0 <= previous <= count:
        raise ValueError("previous milestone outside the new course")
    if reordered:
        # Recheck from the last common boundary of a partially completed
        # block. Re-enter Cargo before attempting final acceptance.
        if 35 <= previous < 38:
            previous = 34
        previous = min(previous, 45)
    return {
        **state, "activeStage": f"pa{max(1, previous)}", "activePhase": "format" if previous else "implement",
        "phaseAttempted": False, "pendingCheckpoint": None, "checkpointReview": None,
        "lastTestStatus": None, "lastExitCode": None,
    }


def upgrade(work, name, assignments, scaffold, apply):
    config_path = work / f"{name}.config.json"
    current = json.loads(config_path.read_text())
    checkout = work / name
    if current["name"] != name or Path(current["workdir"]).resolve() != checkout.resolve():
        raise ValueError("run name or checkout mismatch")
    if current["sourceRelease"].get("auditAssignmentsRevision") == assignments:
        raise ValueError("this assignments revision is already installed")
    run = "-".join(re.sub(r"[^A-Za-z0-9._-]+", "-", current[k]).strip("-")
                   for k in ("name", "model", "reasoningEffort"))
    folder = Path(current["stateBaseDir"]) / run
    state_path = folder / "state.json"
    original = state_path.read_bytes()
    if (folder / "limit-wait.json").exists() or git(checkout, "status", "--porcelain"):
        raise ValueError("upgrade requires a stopped run with a clean checkout and no pending provider wait")
    release, base = validate_release(checkout, assignments, scaffold)
    state = upgrade_state(json.loads(original), count=len(release["cases"]),
                          reordered=(validate_course(release) == "pa46"
                                     and current.get("assignmentLayout") != "rustgm-capstone"))
    updated = config_for(name, work, release, assignments, scaffold, base)
    for key in ("phases", "testCommand", "stopAfterStage", "checks", "assignmentLayout"):
        current[key] = updated[key]
    current["sourceRelease"].update(updated["sourceRelease"])
    files = {config_path: json.dumps(current, indent=2) + "\n"}
    for template in TEMPLATES.glob("*.md"):
        if template.name not in {"AGENTS.md", "spec.md"}:
            files[work / f"{name}.{template.name}"] = template.read_text()
    files[state_path] = json.dumps(state, indent=2) + "\n"
    print(f"{name} will enter {state['activePhase']} at {state['activeStage']} with audit tree {base}")
    subprocess.run([sys.executable, ROOT / "scripts/rustgm-check.py", "audit", base, "--paths-only"], cwd=checkout, check=True)
    if not apply:
        print("Dry run. No config, state or refs changed.")
        return
    if state_path.read_bytes() != original:
        raise ValueError("run state changed during upgrade")
    backup = folder / "release-backups" / assignments
    backup.mkdir(parents=True, exist_ok=False)
    for path in files:
        if path.exists():
            shutil.copy2(path, backup / path.name)
    git(checkout, "update-ref", f"refs/ralph/audit-base/{assignments}", base)
    for path, text in files.items():
        temp = path.with_name(path.name + ".upgrade")
        with temp.open("x") as out:
            out.write(text)
        temp.replace(path)
    print(f"Upgraded {name}. Saved previous files under {backup}")


def install(work, assignments_revision, scaffold_revision):
    files = {}
    for name in PROFILES:
        checkout = work / name
        if not checkout.is_dir():
            raise ValueError(f"checkout missing: {checkout}")
        release, base = validate_release(checkout, assignments_revision, scaffold_revision)
        config = config_for(name, work, release, assignments_revision, scaffold_revision, base)
        files[work / f"{name}.config.json"] = json.dumps(config, indent=2) + "\n"
        for template in TEMPLATES.glob("*.md"):
            if template.name not in {"AGENTS.md", "spec.md"}:
                files[work / f"{name}.{template.name}"] = template.read_text()

    for path, text in files.items():
        if path.exists() and path.read_text() != text:
            raise ValueError(f"refusing to replace different configuration: {path}")
    subprocess.run([sys.executable, ROOT / "scripts/rustgm-check.py", "setup-audit"], check=True)
    for path, text in files.items():
        if not path.exists():
            path.write_text(text)
    print(f"Configured {', '.join(PROFILES)} under {work}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--work", type=Path, default=Path.home() / "work")
    parser.add_argument("--assignments-revision", required=True)
    parser.add_argument("--scaffold-revision", required=True)
    parser.add_argument("--upgrade", choices=PROFILES, help="prepare a stopped run, dry run by default")
    parser.add_argument("--apply", action="store_true", help="install the validated upgrade and back up old files")
    args = parser.parse_args()
    if args.upgrade:
        upgrade(args.work.resolve(), args.upgrade, args.assignments_revision, args.scaffold_revision, args.apply)
    elif args.apply:
        parser.error("--apply requires --upgrade")
    else:
        install(args.work.resolve(), args.assignments_revision, args.scaffold_revision)
