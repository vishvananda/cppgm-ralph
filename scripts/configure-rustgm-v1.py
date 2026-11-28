#!/usr/bin/env python3
"""Install the Ralph configurations and phase templates for the RustGM V1 cohort."""

import argparse
import json
from pathlib import Path
import shlex
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
TEMPLATES = ROOT / "examples" / "rustgm-v1"
PROFILES = {
    "v1sol": ("codex", "gpt-6.2-sol"),
    "v1neon": ("agy", "gemini-4-neon"),
    "v1opus": ("claude", "claude-opus-5-5"),
}


def config_for(name, work, release, assignments_revision, scaffold_revision):
    provider, model = PROFILES[name]
    check = f"python3 {shlex.quote(str(ROOT / 'scripts/rustgm-check.py'))}"
    full = f"{check} through {{{{testStage}}}}"
    prior = (
        "n={{stageNumber}}; if [ \"$n\" -le 1 ]; then "
        "echo '===== ALL TESTS PASSED SUCCESSFULLY! (0/0) ====='; "
        f"else {check} through pa$((n - 1)); fi"
    )
    return {
        "name": name, "provider": provider, "model": model, "reasoningEffort": "xhigh",
        "baseDir": str(work), "workdir": str(work / name), "useExistingWorkdir": True,
        "stateBaseDir": str(work / ".ralph"), "assignmentLayout": "rustgm",
        "initialStage": "pa1", "stopAfterStage": "pa37", "maxTurns": 500,
        "testCommand": full,
        "checks": {
            "tests": {"command": full, "kind": "test", "primary": True, "required": True},
            "priorThroughTests": {"command": prior, "kind": "test", "required": True},
            "stageTests": {"command": f"{check} stage {{{{testStage}}}}", "kind": "test",
                           "primary": True, "required": False},
            "fileAudit": {"command": f"{check} audit {scaffold_revision}", "required": True},
            "stageProgress": {"command": "ralph:current-stage-progress stageTests {{testStage}}",
                              "required": True, "dependsOn": ["priorThroughTests"]},
            "stageProgressPreserved": {
                "command": "ralph:current-stage-progress stageTests {{testStage}} mode=preserve",
                "required": True, "dependsOn": ["priorThroughTests"],
            },
        },
        "phases": [
            {"name": "implement", "checkpointOnRequiredChecks": True,
             "checkpointPhase": "checkpointAudit", "checkpointPhaseEvery": 3,
             "checks": ["priorThroughTests", "stageTests", "fileAudit", "stageProgress"]},
            {"name": "checkpointAudit", "checkpointOnly": True, "runWhenChecksPass": True,
             "returnPhaseOnIncompletePrimary": "implement",
             "checks": ["priorThroughTests", "stageTests", "fileAudit", "stageProgressPreserved"]},
            {"name": "audit", "runWhenChecksPass": True, "checks": ["fileAudit", "tests"]},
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
            "backendLockSha256": release["backend_lock_sha256"], "requiredThrough": "pa37",
        },
    }


def install(work, assignments_revision, scaffold_revision):
    files = {}
    for name in PROFILES:
        checkout = work / name
        if not checkout.is_dir():
            raise ValueError(f"checkout missing: {checkout}")
        ancestor = subprocess.run(
            ["git", "-C", checkout, "merge-base", "--is-ancestor", scaffold_revision, "HEAD"],
            check=False,
        )
        if ancestor.returncode:
            raise ValueError(f"checkout {checkout} does not descend from the scaffold")
        parent = subprocess.check_output(
            ["git", "-C", checkout, "rev-parse", f"{scaffold_revision}^"], text=True,
        ).strip()
        if parent != assignments_revision:
            raise ValueError(f"scaffold parent {parent} does not match the assignment pin")
        release = json.loads((checkout / "export.json").read_text())
        config = config_for(name, work, release, assignments_revision, scaffold_revision)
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
    args = parser.parse_args()
    install(args.work.resolve(), args.assignments_revision, args.scaffold_revision)
