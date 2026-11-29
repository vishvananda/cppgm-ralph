#!/usr/bin/env python3
"""Run pinned RustGM tests and student audits for Ralph."""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys


CASE_LINE = re.compile(r"^(pa\d+/[^:]+): (PASS|FAIL)(?: \(| —|$)")
REFERENCE_SIDECAR = re.compile(r"pa[1-9]\d*/tests/.+\.ref(?:\.(?:stderr|exit_status))?")
CONSUMER_STAGES = {"pa32", "pa33", "pa35", "pa36"}
RALPH_ROOT = Path(__file__).resolve().parents[1]
AUDIT_VENV = RALPH_ROOT / ".ralph/rustgm-audit-venv"
AUDIT_PYTHON = AUDIT_VENV / "bin/python"
SIZE_AUDIT = RALPH_ROOT / "examples/v5rust/rust_audit.py"


def run(command, env):
    return subprocess.Popen(
        command, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, errors="replace", bufsize=1,
    )


def print_output(command, env):
    with run(command, env) as child:
        for line in child.stdout:
            print(line, end="", flush=True)
        return child.wait()


def stage_size(stage, expected):
    if stage == "pa37":
        return 1
    return expected + int(stage in CONSUMER_STAGES or stage == "pa34")


def count_stage(stage, expected, env):
    # PA37 is an integrated gate. Its stage-1 ladder reports ordinary PA
    # counts, none of which substitute for a successful stage-2 comparison.
    command = ["make", "--no-print-directory", "-C", stage, "test"]
    if stage in CONSUMER_STAGES:
        command.append("CONSUMER_ARGS=")
    if stage == "pa37":
        command.extend(["PA37_ARGS=", "PA37_LADDER_THROUGH=24",
                        f"RUSTGM_STAGE0={env['RUSTGM_TEST_APP']}"])
    count = None
    extra_pass = False
    matched_inception = False
    finished_inception = False
    seen_failure = False
    summary = re.compile(rf"^{stage}: (\d+)/(\d+)(?: consumers passed in .+)?$")
    with run(command, env) as child:
        for raw_line in child.stdout:
            line = raw_line.rstrip("\r\n")
            if match := summary.fullmatch(line):
                count = (int(match[1]), int(match[2]))
            if line.startswith("MATCH rustgm:"):
                matched_inception = True
            if line.startswith("PA37: PASS in "):
                finished_inception = True
            if line.startswith("pa34/build-driver: PASS"):
                extra_pass = True
            if match := CASE_LINE.match(line):
                if match[2] == "FAIL":
                    seen_failure = True
                    detail = line.split(": ", 1)[1].removeprefix("FAIL").lstrip(" —")
                    message = "RustGM case failed" if detail == "(0/1)" else detail or "RustGM case failed"
                    print(f"{match[1]}: ERROR: {message}", flush=True)
                continue
            print(line, flush=True)
        result = child.wait()

    if stage == "pa37":
        return int(result == 0 and matched_inception and finished_inception), 1

    total = stage_size(stage, expected)
    if not count or count[1] != expected or not 0 <= count[0] <= expected:
        print(f"{stage}/report: ERROR: expected a complete report for {expected} RustGM cases", flush=True)
        return 0, total
    passed = count[0]
    if stage in CONSUMER_STAGES:
        # A valid consumer count does not imply ancillary repro or lint success.
        passed += int(result == 0 and passed == expected)
    elif stage == "pa34":
        passed += int(extra_pass)
    if result != 0 and passed == total:
        print(f"{stage}/report: ERROR: native suite failed after reporting all cases passed", flush=True)
        return 0, total
    if result != 0 and not seen_failure:
        print(f"{stage}/report: ERROR: native suite exited {result}", flush=True)
    return passed, total


def test(stage, through):
    with Path("export.json").open() as stream:
        counts = json.load(stream)["cases"]
    stages = [f"pa{i}" for i in range(1, int(stage[2:]) + 1)] if through else [stage]
    if any(name not in counts for name in stages):
        raise ValueError(f"{stage} is outside the RustGM student export")
    env = os.environ.copy()
    env.pop("RUSTGM_TEST_APP", None)
    if print_output(["make", "--no-print-directory", "all"], env) != 0:
        print(f"===== {stages[0]} =====")
        print(f"{stages[0]}/build: ERROR: the student compiler failed to build")
        return 1
    env["RUSTGM_TEST_APP"] = str(Path("obj/student/release/rustgm").resolve())
    passed = total = 0
    for name in stages:
        print(f"===== {name} =====", flush=True)
        expected = counts[name]
        print(f"{name}/course: running {stage_size(name, expected)} tests", flush=True)
        stage_passed, stage_total = count_stage(name, expected, env)
        passed += stage_passed
        total += stage_total
        status = "PASS" if stage_passed == stage_total else "FAIL"
        print(f"{name}/course: {status} ({stage_passed}/{stage_total})", flush=True)
        if status == "FAIL":
            print(f"===== TEST SUMMARY: {passed} / {total} TESTS PASSED =====")
            return 1
    print(f"===== ALL TESTS PASSED SUCCESSFULLY! ({passed}/{total}) =====")
    return 0


def editable_references(base, changed):
    candidates = sorted(name for name in changed if REFERENCE_SIDECAR.fullmatch(name))
    if not candidates:
        return set()
    pinned = subprocess.check_output(["git", "--literal-pathspecs", "ls-tree", "-r", "-z", base, "--", *candidates])
    editable = set()
    for entry in pinned.split(b"\0"):
        if not entry:
            continue
        metadata, name = entry.split(b"\t", 1)
        mode, kind, _ = metadata.split()
        path = Path(os.fsdecode(name))
        if (kind == b"blob" and mode in (b"100644", b"100755") and not path.is_symlink() and path.is_file()
                and bool(path.stat().st_mode & 0o111) == (mode == b"100755")):
            editable.add(path.as_posix())
    return editable


def audit(base):
    tracked = subprocess.check_output(["git", "diff", "--name-only", "-z", "--no-renames", base, "--"])
    untracked = subprocess.check_output(["git", "ls-files", "--others", "--exclude-standard", "-z"])
    allowed = {"Cargo.toml", "Cargo.lock"}
    directories = ("src/", "notes/", "student.tests/")
    changed = set(os.fsdecode(name) for name in (tracked + untracked).split(b"\0") if name)
    references = editable_references(base, changed)
    protected = sorted(name for name in changed - references if name not in allowed and not name.startswith(directories))
    for name in protected:
        print(f"Protected course file changed: {name}")
    if not protected:
        detail = f", including {len(references)} existing reference sidecars" if references else ""
        print(f"RustGM path audit passed ({len(changed)} files compared with {base}{detail})", flush=True)
    if not AUDIT_PYTHON.is_file():
        raise ValueError(f"size audit environment missing; run {sys.executable} {__file__} setup-audit")
    size_status = subprocess.call([AUDIT_PYTHON, SIZE_AUDIT, "--student-sizes"])
    return int(bool(protected) or size_status != 0)


def setup_audit():
    if not AUDIT_PYTHON.is_file():
        subprocess.run([sys.executable, "-m", "venv", AUDIT_VENV], check=True)
    subprocess.run(
        [AUDIT_PYTHON, "-m", "pip", "install", "tree-sitter==0.25.2", "tree-sitter-rust==0.24.0"],
        check=True,
    )
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subcommands = parser.add_subparsers(dest="command", required=True)
    for command in ("stage", "through"):
        subcommands.add_parser(command).add_argument("stage")
    subcommands.add_parser("audit").add_argument("base")
    subcommands.add_parser("setup-audit")
    args = parser.parse_args()
    try:
        if args.command == "audit":
            return audit(args.base)
        if args.command == "setup-audit":
            return setup_audit()
        if not re.fullmatch(r"pa(?:[1-9]|[1-9][0-9])", args.stage):
            raise ValueError(f"invalid stage: {args.stage}")
        return test(args.stage, args.command == "through")
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"RustGM check failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
