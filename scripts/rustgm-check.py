#!/usr/bin/env python3
"""Run pinned RustGM tests and student audits for Ralph."""

import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


CASE_LINE = re.compile(r"^(pa\d+/[^:]+): (PASS|FAIL)(?: \(| —|$)")
REFERENCE_SIDECAR = re.compile(r"pa[1-9]\d*/tests/.+\.ref(?:\.(?:stderr|exit_status))?")
CONSUMER_STAGES = {"pa32", "pa33", "pa35", "pa36"}
RALPH_ROOT = Path(__file__).resolve().parents[1]
AUDIT_VENV = RALPH_ROOT / ".ralph/rustgm-audit-venv"
AUDIT_PYTHON = AUDIT_VENV / "bin/python"
SIZE_AUDIT = RALPH_ROOT / "examples/v5rust/rust_audit.py"
GUARDED_GATES = {"cargo", "host-tools", "hosted", "targets", "source-transport", "native"}
STORAGE_REFUSAL = re.compile(r"^storage: Only ([\d.]+) GiB free; ([\d.]+) GiB required\.", re.MULTILINE)


class StorageBlocked(Exception):
    """A guard prevented the suite from running. There is no score for this gate."""


def storage_status():
    # Query the pinned grader with the same environment and filesystem as the checks.
    scripts = Path("scripts").resolve()
    if not (scripts / "storage.py").is_file():
        return None
    sys.path.insert(0, str(scripts))
    try:
        from storage import minimum_reserve
        reserve = minimum_reserve()
    finally:
        sys.path.pop(0)
    if not math.isfinite(reserve) or reserve < 0:
        raise ValueError("invalid RustGM storage reserve")
    return {"freeGiB": shutil.disk_usage(scripts.parent).free / 1024**3, "reserveGiB": reserve}


def verification_scope(contract, mode):
    # Historical PA37 has no ordinary tests. Final acceptance combines
    # ordinary cases and a complete self-host on both course orders.
    if mode == "progress" and contract["ordinary"] and "self-hosting" in contract["full"]:
        return "ordinary"
    return "full"


def preflight_storage(plan, stages, mode, quick):
    # Skip unguarded checks, including the PA38+ prior text pass. Check a full
    # ladder before spending time rebuilding earlier stages for a blocked gate.
    if not plan or quick:
        return
    for stage in stages:
        scope = verification_scope(plan["stages"][stage], mode)
        for gate in plan["stages"][stage][scope]:
            if gate not in GUARDED_GATES:
                continue
            space = storage_status()
            if space and space["freeGiB"] < space["reserveGiB"]:
                raise StorageBlocked(stage, gate, space["freeGiB"], space["reserveGiB"])
            return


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


CASE_GATES = {"cargo", "text", "host-tools", "consumers"}


def self_host_evidence(stage, details, summary, seed):
    profile = details["ladder"]
    final = profile == "complete"
    labels = details["ladder_checks"]
    if (profile not in ("pa1-pa24", "complete") or not labels or len(set(labels)) != len(labels)
            or (not final and set(labels) != {f"text:pa{i}" for i in range(1, 25)})
            or ("scope" in summary and summary["scope"] != profile)):
        raise ValueError(f"{stage}: inconsistent self-hosting profile")
    ladder = summary["full_ladder" if final else "ladder"]
    controls = summary["negative_controls"]
    comparison = summary["comparison"]
    if (summary["stage"] != stage or summary["passed"] is not True
            or summary["stage0_sha256"] != seed or summary["artifact"] != "lowir"
            or summary["optimization"] != 3 or comparison["bringup_records"] != 0
            or not comparison["outputs"]["object"]["sha256"] or not comparison["linked_compiler"]["sha256"]
            or ladder["passed"] is not True or (ladder["total" if final else "through"] != len(labels))
            or controls["perturbed_stage2_rejected"] is not True
            or controls["bringup_record_rejected"] is not True):
        raise ValueError(f"{stage}: incomplete self-hosting evidence")
    for key in ("stage1", "stage2"):
        action = "reused" if summary[key]["reused"] else "rebuilt"
        print(f"{stage} {key} {action}", flush=True)


def check_gate(stage, name, details, row, seed):
    """Count cases only where the grader reports an exhaustive case inventory."""
    passed = row["passed"] is True
    failures = row["failures"]
    # Space can fall below the reserve during the ladder. A guard refusal can
    # also cause a secondary "missing receipt" error in the verification driver.
    if name in GUARDED_GATES and not passed and row["status"] and not failures:
        refusal = STORAGE_REFUSAL.search(row.get("diagnostic") or "")
        if refusal:
            raise StorageBlocked(stage, name, *map(float, refusal.groups()))
    if passed and (row["status"] != 0 or failures or row.get("error")):
        raise ValueError(f"{stage}/{name}: contradictory verification result")
    if name == "self-hosting" and passed:
        self_host_evidence(stage, details, row["stages"], seed)
    for part in row.get("coverage", []):
        print(f"{stage}/{name} executed {len(part.get('executed', []))}, "
              f"compile only {len(part.get('compile_only', []))}, rejected {len(part.get('rejected', []))}")
    if not passed:
        for failure in failures:
            # Group stage 1 failures by ladder check. The entire
            # self-hosting gate still contributes just one result to the grade.
            if name == "self-hosting" and "check" in failure:
                cases = ", ".join(failure.get("cases") or [])
                detail = f" ({cases})" if cases else ""
                log = failure.get("log") or row.get("ladder") or row.get("log")
                print(f"{stage}/{name}: ERROR: stage 1 {failure['check']} failed{detail}"
                      + (f" (log {log})" if log else ""), flush=True)
                continue
            print(f"{stage}/{failure['case']}: ERROR: {str(failure.get('errors') or name)[:350]}")
        if not failures or row.get("error"):
            diagnostic = row.get("error") or row.get("diagnostic") or "required check failed"
            print(f"{stage}/{name}: ERROR: {diagnostic} (log {row.get('log')})", flush=True)
    if name not in CASE_GATES:
        return int(passed)
    expected = details["count"]
    # A consumer report can have all cases passing while failing reproducibility or lint.
    ancillary = int(name == "consumers")
    if (row.get("scope") != "full" or row.get("count") != expected
            or len({f["case"] for f in failures}) != len(failures) or len(failures) > expected):
        if passed:
            raise ValueError(f"{stage}/{name}: incomplete or filtered case evidence")
        return 0
    if not passed and not failures and not ancillary:
        return 0
    return expected - len(failures) + ancillary * int(passed)


def verify_stage(stage, export, mode, env, seed):
    contract = export["verification"]["stages"][stage]
    gates = ["text"] if mode == "progress" else contract[mode]
    deferred = [gate for gate in contract["full"] if gate not in gates]
    if not gates or len(set(gates)) != len(gates) or not set(gates) <= set(contract["full"]):
        raise ValueError(f"{stage}: invalid verification plan")
    total = sum(contract["gates"][gate]["count"] + int(gate == "consumers") if gate in CASE_GATES
                else 1 for gate in gates)
    if deferred:
        print(f"{stage} deferred to full verification: {', '.join(deferred)}")
    print(f"{stage}/course: running {total} tests", flush=True)
    command = [sys.executable, "scripts/verify_assignment.py", stage, "--mode", mode,
               "--app", env["RUSTGM_TEST_APP"], "--jobs", env.get("RUSTGM_TEST_JOBS", "4"),
               "--artifact", "lowir", "--work", "obj/ralph-verification"]
    if mode == "progress":
        command.extend(["--gate", "text"])
    with tempfile.TemporaryDirectory(dir="obj", prefix="ralph-check-") as temp:
        output = Path(temp).resolve() / "report.json"
        result = subprocess.run([*command, "--json-out", output], env=env, stdout=subprocess.DEVNULL)
        report = json.loads(output.read_bytes())
    rows = report["gates"]
    success = result.returncode == 0
    if (report.get("error") or report["schema"] != 1 or report["stage"] != stage or report["mode"] != mode
            or report["source_commit"] != export["source_commit"] or report["app"] != env["RUSTGM_TEST_APP"]
            or (report["app_sha256"] != seed and (success or report["app_sha256"] is not None))
            or report["required"] != contract["full"] or report["selected"] != gates
            or report["deferred"] != deferred or [row["gate"] for row in rows] != gates
            or report["exit_status"] != result.returncode or report["passed"] is not success
            or report["accepted"] is not (mode == "full" and success)):
        raise ValueError(f"{stage}: inconsistent verification report: {report.get('error') or report.get('evidence')}")
    print(f"Evidence: {report['evidence']}")
    done = sum(check_gate(stage, gate, contract["gates"][gate], row, seed)
               for gate, row in zip(gates, rows))
    if success != (done == total):
        raise ValueError(f"{stage}: verification disagrees with gate results")
    return done, total


def test(stage, mode):
    export = json.loads(Path("export.json").read_text())
    counts = export["cases"]
    number = int(stage[2:])
    through = mode in {"through", "scan", "prior"}
    last = number - int(mode == "prior")
    stages = [f"pa{i}" for i in range(1, last + 1)] if through else [stage]
    if stage not in counts or any(name not in counts for name in stages):
        raise ValueError(f"{stage} is outside the RustGM student export")
    plan = export.get("verification")
    if plan and (plan["schema"] != 1 or plan["driver"] != "scripts/verify_assignment.py"):
        raise ValueError("unsupported RustGM verification contract")
    if not plan and number >= 38:
        raise ValueError("PA38+ requires a pinned export with verification metadata")
    quick = mode == "prior" and number >= 38
    if quick:
        print("Deferred to verification: prior consumers, driver, self-hosting, host tools and native checks.")
        stages = [name for name in stages if "text" in plan["stages"][name]["full"]]
    preflight_storage(plan, stages, mode, quick)
    env = os.environ.copy()
    for key in ("RUSTGM_TEST_APP", "RUSTGM_STAGE0", "PA37_WORK", "PA45_WORK", "PA46_WORK", "MAKEFLAGS", "MFLAGS", "GNUMAKEFLAGS"):
        env.pop(key, None)
    if stages and print_output(["make", "--no-print-directory", "all"], env) != 0:
        print(f"{stage}/build: ERROR: the student compiler failed to build")
        return 1
    app = Path("obj/student/release/rustgm").resolve()
    env["RUSTGM_TEST_APP"] = str(app)
    seed = None
    if stages and plan:
        with app.open("rb") as stream:
            seed = hashlib.file_digest(stream, "sha256").hexdigest()
    passed = total = 0
    for name in stages:
        print(f"===== {name} =====", flush=True)
        if plan:
            scope = "progress" if quick else verification_scope(plan["stages"][name], mode)
            done, size = verify_stage(name, export, scope, env, seed)
        else:
            print(f"{name}/course: running {stage_size(name, counts[name])} tests", flush=True)
            done, size = count_stage(name, counts[name], env)
        passed += done
        total += size
        status = "PASS" if done == size else "FAIL"
        print(f"{name}/course: {status} ({done}/{size})", flush=True)
        if status == "FAIL" and mode != "scan":
            break
    if quick:
        # This generic prerequisite is never a full through report.
        print(f"Prior text checks: {passed}/{total}")
    elif passed == total:
        print(f"===== ALL TESTS PASSED SUCCESSFULLY! ({passed}/{total}) =====")
    else:
        print(f"===== TEST SUMMARY: {passed} / {total} TESTS PASSED =====")
    return int(passed != total)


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


def format_sources(check):
    # Use exactly the size audit's inventory, including files outside Cargo's
    # module graph. Avoid following #[path] references into student fixtures.
    root = Path("src")
    files = sorted(path for path in root.rglob("*.rs") if path.is_file())
    if not files or root.is_symlink() or any(path.is_symlink() for path in files):
        raise ValueError("expected regular Rust compiler sources under src/")
    config = RALPH_ROOT / "examples/rustgm-v1/rustfmt.toml"
    command = ["rustup", "run", "1.98.0", "rustfmt", "--config-path", config,
               "--config", "skip_children=true", "--color", "never"]
    verify = [*command, "--check", "--files-with-diff", *files]
    if check:
        if subprocess.call(verify) != 0:
            print(f"RustGM formatting failed. Run python3 {Path(__file__).resolve()} fmt and review the diff.")
            return 1
    else:
        # A first pass can expose a second formatting change in nested code.
        for attempt in range(2):
            subprocess.run([*command, *files], check=True)
            if subprocess.call(verify, stdout=None if attempt else subprocess.DEVNULL) == 0:
                break
        else:
            raise ValueError("rustfmt did not converge, review the reported files")
    print(f"RustGM formatting passed for {len(files)} files (Rust 1.98.0, edition 2024)", flush=True)
    return 0


def audit(base, *, rustfmt=False, paths_only=False):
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
    if paths_only or protected:
        return int(bool(protected))
    if rustfmt and format_sources(check=True):
        return 1
    if not AUDIT_PYTHON.is_file():
        raise ValueError(f"size audit environment missing; run {sys.executable} {__file__} setup-audit")
    return subprocess.call([AUDIT_PYTHON, SIZE_AUDIT, "--student-sizes"])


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
    for command in ("stage", "through", "progress", "prior", "scan"):
        subcommands.add_parser(command).add_argument("stage")
    audit_parser = subcommands.add_parser("audit")
    audit_parser.add_argument("base")
    flags = audit_parser.add_mutually_exclusive_group()
    flags.add_argument("--rustfmt", action="store_true", help="require pinned formatting before counting lines")
    flags.add_argument("--paths-only", action="store_true", help="validate release integration before migration")
    subcommands.add_parser("fmt").add_argument("--check", action="store_true")
    subcommands.add_parser("setup-audit")
    subcommands.add_parser("storage")
    args = parser.parse_args()
    try:
        if args.command == "storage":
            print(json.dumps(storage_status()))
            return 0
        if args.command == "audit":
            return audit(args.base, rustfmt=args.rustfmt, paths_only=args.paths_only)
        if args.command == "fmt":
            return format_sources(check=args.check)
        if args.command == "setup-audit":
            return setup_audit()
        if not re.fullmatch(r"pa(?:[1-9]|[1-9][0-9])", args.stage):
            raise ValueError(f"invalid stage: {args.stage}")
        return test(args.stage, args.command)
    except StorageBlocked as error:
        stage, gate, free, reserve = error.args
        print(f"RustGM storage blocked {stage}/{gate}: {free:.2f} GiB free, {reserve:g} GiB required", flush=True)
        return os.EX_TEMPFAIL
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
        print(f"RustGM check failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
