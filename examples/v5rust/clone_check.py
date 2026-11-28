#!/usr/bin/env python3
"""Protected assignment gates with frozen anchors and added course cases."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from functools import cache
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import mkdtemp
import tomllib

from clone_common import (ARTIFACTS, CONTROL, COURSE_LAYOUT, REFERENCE, ROOT, SETTINGS, TOOLS,
                          BOOTSTRAP_STAGE, CORRECTNESS_STAGES, DEBUG_STAGES, DRIVER_TOOL,
                          IR_OPT_STAGE, BACKEND_OPT_STAGE, primary_tool, correctness_numbers,
                          candidate_path, clean_env, digest, file_digest, run, run_course, write_json)

ACTIVE_STAGE = 1


@cache
def manifest():
    return json.loads((CONTROL / "manifest.json").read_text())


def build():
    code, out, err = run(["cargo", "build", "--manifest-path", "dev/Cargo.toml",
                          "--workspace", "--release", "--locked"], timeout=1800)
    if code:
        sys.stdout.buffer.write(out + err)
        raise RuntimeError("Rust workspace build failed")


def preflight():
    frozen = manifest()
    case_relocations(frozen)
    for name, expected in frozen["protected"].items():
        path = ROOT / name
        if not path.is_file() or file_digest(path) != expected:
            raise RuntimeError(f"protected scaffold/input changed: {name}")
    for tool, expected in frozen["oracle_tools"].items():
        if file_digest(REFERENCE / "dev" / tool) != expected:
            raise RuntimeError(f"oracle tool changed: {tool}")
    for name, expected in frozen["oracle_sources"].items():
        if file_digest(REFERENCE / name) != expected:
            raise RuntimeError(f"oracle source changed: {name}")
    cargo = tomllib.loads((ROOT / "dev/Cargo.toml").read_text())
    build_script_policy(frozen, cargo)
    if cargo.get("workspace", {}).get("lints") != frozen["workspace_lints"]:
        raise RuntimeError("workspace lint policy changed")
    if cargo.get("lints", {}).get("workspace") is not True:
        raise RuntimeError("compiler package must inherit workspace lints")
    for tool in TOOLS:
        path = candidate_path(tool)
        if not path.is_file() or path.read_bytes()[:4] != b"\x7fELF":
            raise RuntimeError(f"missing Rust binary: {path}; run make build")
        if path.resolve().is_relative_to(REFERENCE):
            raise RuntimeError("candidate tool resolves to the C++ oracle")
    print("Clone input, tool routing and oracle integrity: PASS")


def build_script_policy(frozen, cargo):
    if cargo.get("package", {}).get("build") not in (None, False, "build.rs"):
        raise RuntimeError("alternate compiler build script needs a reviewed scaffold update")
    if (ROOT / "dev/build.rs").exists():
        reviewed = ("dev/build.rs", "dev/build_support/host_configuration.rs",
                    "dev/bin/builtin_host_configuration.rs")
        if any(name not in frozen["protected"] for name in reviewed):
            raise RuntimeError("compiler build.rs needs a reviewed scaffold update")


def routes(stage):
    number = int(stage[2:])
    primary = primary_tool(number)
    adapter = lambda tool: str(CONTROL / "bin" / tool)
    backend = adapter("lowir2native") if max(number, ACTIVE_STAGE) >= 24 else str(REFERENCE / "dev/lowir2native")
    return ["CXX=/usr/bin/g++", "CPPGM_HOST_CXX=/usr/bin/g++", "CPPGM_TEST_RUNNER=0",
            "CPPGM_SKIP_DEV_REBUILD=1", "TEST_DEPS=", "RUN_CHECK_DEPS=",
            "CPPGM_TEST_APP=" + adapter(primary), "NATIVE_REFERENCE_APP=" + backend,
            "LOWIROPT_APP=" + adapter("lowiropt"),
            "LOWIR2NATIVE_APP=" + adapter("lowir2native"),
            "CPPGM_DRIVER_APP=" + adapter(DRIVER_TOOL),
            "CPPGM_LOWIR_BEHAVIOR_APP=" + backend,
            "CPPGM_CPPGM_APP=" + adapter(DRIVER_TOOL),
            "CPPGM_LOWIROPT_APP=" + adapter("lowiropt"),
            "CPPGM_LOWIR2NATIVE_APP=" + adapter("lowir2native")]


def execute_case(stage, case, self_check=False):
    identifier = digest((stage + "/" + case).encode())[:20]
    directory = ARTIFACTS / "cases" / stage / identifier
    directory.mkdir(parents=True, exist_ok=True)
    trace = directory / "trace.jsonl"
    trace.unlink(missing_ok=True)
    shutil.rmtree(directory / "mismatches", ignore_errors=True)
    env = clean_env()
    env["V5RUST_TRACE"] = str(trace)
    # Focused compare workers otherwise may print FAIL yet return zero when
    # KEEP_GOING is explicitly set. Cases are already independent parallel jobs.
    env["KEEP_GOING"] = "0"
    if self_check:
        env["V5RUST_ORACLE_SELF_CHECK"] = "1"
    extra = []
    if stage in (f"pa{IR_OPT_STAGE}", f"pa{BACKEND_OPT_STAGE}") and case.startswith("tests/regression/"):
        parts = case.split("/")
        if parts[2] in ("o0", "o1", "o2", "o3"):
            extra.append(parts[2].upper() + "_TEST_ROOT=" + "/".join(parts[:3]))
        elif parts[2] in ("driver", "behavior") and parts[3] in ("o0", "o1", "o2", "o3"):
            extra.append(parts[2].upper() + "_" + parts[3].upper() + "_TEST_ROOT=" + "/".join(parts[:4]))
    command = ["make", "--no-print-directory", "-s", "-C", stage,
               "check", "TEST=" + case, *routes(stage), *extra]
    cwd = ROOT
    v9_pa30 = COURSE_LAYOUT.get("id") == "v9" and stage == "pa30"
    if v9_pa30 and case.startswith("tests/target-features/"):
        command = native_program_command(case)
        cwd = ROOT / stage
    if COURSE_LAYOUT.get("id") == "v9" and stage == "pa33":
        quality_routes = {"kernels": "QUALITY_KERNEL_ROOT", "improvements": "IMPROVEMENT_TEST_ROOT"}
        for target, variable in quality_routes.items():
            if case.startswith(f"tests/{target}/"):
                command = ["make", "--no-print-directory", "-s", "-C", stage, f"test-{target}",
                           f"{variable}={case}", *routes(stage)]
                break
        if case == "tests/regression/controls/400-host-loop-alignment.t":
            command = ["perl", "../scripts/check_lowir_native_loop_alignment.pl",
                       str(CONTROL / "bin" / DRIVER_TOOL), case]
            cwd = ROOT / stage
    if stage == "pa32" and case == "tests/regression/controls/537-o3-addressed-scalar-slot.t":
        # This fixture's owner is in test-regression, but the inherited focused
        # CHECK_RUN table omits its route. Invoke that same owning checker.
        command = ["perl", "../scripts/check_lowir_addressed_scalar_slots.pl",
                   str(CONTROL / "bin/lowiropt"), str(CONTROL / "bin" / DRIVER_TOOL), case]
        cwd = ROOT / stage
    code, out, err = run(command, cwd=cwd, env=env, timeout=240)
    if v9_pa30 and case.startswith("tests/run/") and code == 0 and not trace.exists():
        # A hosted-only fixture can pass the course check without a differential receipt.
        code, native_out, native_err = run(native_program_command(case), cwd=ROOT / stage,
                                           env=env, timeout=240)
        out += native_out
        err += native_err
    (directory / "course.log").write_bytes(out + err)
    records = [json.loads(line) for line in trace.read_text().splitlines()] if trace.exists() else []
    passed = code == 0 and bool(records) and all(record["match"] for record in records)
    return {"case": case, "passed": passed, "course_exit": code,
            "invocations": len(records), "log": str(directory / "course.log"),
            "trace": str(trace)}


def native_program_command(case):
    return ["perl", "../scripts/check_cppgm_native_programs.pl",
            str(CONTROL / "bin" / DRIVER_TOOL), case, str(CONTROL / "bin/lowir2native")]


def stage_cases(stage):
    # Frozen anchors remain required even if a file disappears. New executed
    # regressions must also enter differential checks and identity preservation.
    frozen = manifest()["stages"][stage]
    discovered = {path.relative_to(ROOT / stage).as_posix()
                  for path in (ROOT / stage / "tests").rglob("*.t")
                  if path.is_file() and "debuginfo" not in path.relative_to(ROOT / stage).parts}
    return [*frozen, *sorted(discovered - set(frozen))]


def stage_check(stage, self_check=False, *, summarize=True):
    if stage == BOOTSTRAP_STAGE:
        from clone_bootstrap import progress
        return progress()
    return report_stage_results(stage, run_cases(stage, stage_cases(stage), self_check), summarize=summarize)


def run_cases(stage, cases, self_check=False):
    if not cases:
        return []
    with ThreadPoolExecutor(max_workers=8) as pool:
        return list(pool.map(lambda case: execute_case(stage, case, self_check), cases))


def report_stage_results(stage, results, *, summarize=False):
    print(f"===== {stage} =====", flush=True)
    for result in results:
        verdict = "PASS (1/1)" if result["passed"] else "FAIL (0/1)"
        print(f"clone/{stage}/{result['case']}: {verdict}")
        if not result["passed"]:
            print(f"  evidence: {result['trace']} ; {result['log']}")
    write_json(ARTIFACTS / "results" / (stage + ".json"), {
        "stage": stage, "manifest_sha256": file_digest(CONTROL / "manifest.json"),
        "binaries": {tool: file_digest(candidate_path(tool)) for tool in TOOLS},
        "results": results})
    passed = sum(result["passed"] for result in results)
    if summarize:
        print(f"===== TEST SUMMARY: {passed} / {len(results)} TESTS PASSED =====")
    return passed == len(results)


def passing_targets(status, stage):
    return {target["name"] for entry in status.get("stages", []) if entry["name"] == stage
            for target in entry.get("targets", []) if target.get("status") == "pass"}


def case_relocations(frozen):
    """Validate owner-reviewed identity changes against the frozen inventory."""
    relocations = frozen.get("case_identity_relocations", {})
    anchors = {f"clone/{stage}/{case}" for stage, cases in frozen["stages"].items()
               for case in cases}
    if not isinstance(relocations, dict):
        raise ValueError("case identity relocations must be a mapping")
    pattern = r"clone/(?:" + "|".join(map(re.escape, CORRECTNESS_STAGES)) + r")/tests/[^\s]+\.t"
    for old, new in relocations.items():
        if (not isinstance(old, str) or not isinstance(new, str)
                or not re.fullmatch(pattern, old) or not re.fullmatch(pattern, new)
                or any(part in (".", "..", "") for name in (old, new) for part in name.split("/"))
                or old in anchors or new not in anchors):
            raise ValueError(f"invalid case identity relocation: {old!r} -> {new!r}")
    return relocations


def preserve(stage):
    state_dir = Path(SETTINGS["state_dir"])
    current_log = state_dir / "last-test.log"
    if not current_log.exists():
        print("No Ralph check yet; preservation begins with its first result.")
        return True
    current = set(re.findall(r"^(clone/[^\n]+): PASS \(1/1\)$", current_log.read_text(), re.M))
    required = set()
    state_file = state_dir / "state.json"
    if state_file.exists():
        required |= passing_targets(json.loads(state_file.read_text()).get("lastTestStatus", {}), stage)
    events = state_dir / "events/run.jsonl"
    if events.exists():
        with events.open() as stream:
            for line in stream:
                try:
                    event = json.loads(line).get("event", {})
                except json.JSONDecodeError:
                    continue
                if event.get("action") == "checked":
                    required |= passing_targets(event.get("phaseStatus", {}).get("testStatus", {}), stage)
    relocations = case_relocations(manifest())
    canonical = set()
    for target in sorted(required):
        replacement = relocations.get(target, target)
        if replacement != target:
            print(f"Reviewed case relocation: {target} -> {replacement}")
        if replacement == target or replacement.split("/", 2)[1] == stage:
            canonical.add(replacement)
    required = canonical
    missing = sorted(required - current)
    for target in missing:
        print("Previously passing case regressed:", target)
    print(f"Case identity preservation: {len(required) - len(missing)}/{len(required)}")
    return not missing


def run_course_stage(stage, target, directory, *, report_cases=False, cwd=None):
    jobs = SETTINGS.get("course_workers", 8)
    if type(jobs) is not int or jobs < 1:
        raise ValueError("course_workers must be a positive integer")
    directory.mkdir(parents=True, exist_ok=True)
    trace = directory / "trace.jsonl"
    trace.unlink(missing_ok=True)
    shutil.rmtree(directory / "mismatches", ignore_errors=True)
    env = clean_env()
    env["CPPGM_TEST_JOBS"] = str(jobs)
    env["V5RUST_TRACE"] = str(trace)
    cwd = ROOT / stage if cwd is None else cwd
    if report_cases:
        env.update(VERBOSE="1", CPPGM_TEST_RUN_ID=directory.name,
                   V5RUST_CASE_ROOT=str(cwd))
    course_passed = run_course(["make", "--no-print-directory", "-s", target, *routes(stage)],
                               cwd=cwd, artifacts=directory, env=env)
    records = [json.loads(line) for line in trace.read_text().splitlines()] if trace.exists() else []
    passed = course_passed and bool(records) and all(record["match"] for record in records)
    print(f"{stage} {target}: {'PASS' if passed else 'FAIL'}; {directory}")
    return passed, records


def course(stage, target="test"):
    passed, _ = run_course_stage(stage, target, ARTIFACTS / "course" / stage / target)
    return passed


def batch_case_results(cases, records, directory):
    by_case = {}
    for record in records:
        case = record.get("case")
        if case in cases:
            by_case.setdefault(case, []).append(record)

    results = {}
    for case, invocations in by_case.items():
        trace = directory / (digest(case.encode())[:20] + '.jsonl')
        trace.write_text(''.join(json.dumps(record, sort_keys=True) + '\n' for record in invocations))
        results[case] = {'case': case, 'passed': True, 'course_exit': 0,
                         'invocations': len(invocations), 'log': str(directory / 'course.log'),
                         'trace': str(trace)}
    return results


def historical_native_case(case, source, checkout, evidence):
    directory = evidence / digest(case.encode())[:20]
    directory.mkdir()
    trace = directory / 'trace.jsonl'
    env = dict(clean_env(), V5RUST_TRACE=str(trace), KEEP_GOING='0')
    tool = str(CONTROL / 'bin/lowir2native')
    level = source.parent.name
    if level in ('o1', 'o2', 'o3'):
        env['CPPGM_APP_ARGS'] = '-' + level.upper()
        command = ['perl', '../scripts/run_lowir_native_tests_worker.pl', tool, 'historical', case]
    elif case.startswith('tests/regression/controls/'):
        command = ['perl', '../scripts/check_lowir_native_structural_controls.pl',
                   tool, str(CONTROL / 'bin' / DRIVER_TOOL), case]
    else:
        return None
    shutil.copyfile(source, checkout / case)
    code, out, err = run(command, cwd=checkout, env=env, timeout=240)
    sidecars = ('impl.exit_status', 'impl.stdout', 'impl.stderr',
                'program.exit_status', 'program.stdout', 'program.stderr')
    if level in ('o1', 'o2', 'o3') and code == 0:
        for suffix in sidecars:
            expected = source.with_suffix(f'.ref.{suffix}')
            actual = (checkout / case).with_suffix(f'.historical.{suffix}')
            if not actual.is_file() or actual.read_bytes() != (expected.read_bytes() if expected.is_file() else b''):
                code = 1
                err += f'Historical {suffix} differs for {case}\n'.encode()
    log = directory / 'course.log'
    log.write_bytes(out + err)
    records = [json.loads(line) for line in trace.read_text().splitlines()] if trace.is_file() else []
    return {'case': case, 'passed': code == 0 and bool(records) and all(row['match'] for row in records),
            'course_exit': code, 'invocations': len(records), 'log': str(log), 'trace': str(trace)}


def relocated_native_cases(cases, directory):
    owning_stage = REFERENCE / 'pa34'
    relocated = {case for case in cases if case.startswith('tests/regression/')
                 and (owning_stage / case).is_file() and not (REFERENCE / 'pa33' / case).exists()}
    if not relocated:
        return {}
    # Use the pinned owner's current fixtures and sidecars. Retain byte and
    # behavior checks of the historical input when its source has changed.
    work = directory / 'native-work'
    checkout = work / 'pa34'
    checkout.mkdir(parents=True)
    for dep in ('dev', 'doc', 'scripts', 'shared', 'pa16', 'pa24', 'pa28', 'pa29', 'pa30', 'pa31', 'pa32', 'pa33', 'pa36'):
        (work / dep).symlink_to(REFERENCE / dep, target_is_directory=True)
    shutil.copy2(owning_stage / 'Makefile', checkout / 'Makefile')
    for name in ('maintainer', 'scripts', 'tests'):
        shutil.copytree(owning_stage / name, checkout / name, ignore_dangling_symlinks=True)
    evidence = directory / 'owning-native'
    passed, records = run_course_stage('pa34', 'test-regression', evidence, report_cases=True, cwd=checkout)
    if not passed:
        return {}
    results = batch_case_results(relocated, records, evidence)
    for case in sorted(results):
        source = ROOT / 'pa33' / case
        if source.is_file() and file_digest(source) == file_digest(owning_stage / case):
            continue
        if source.is_file():
            historical = historical_native_case(case, source, checkout, evidence)
            if historical is not None:
                results[case] = historical
                continue
        del results[case]
    return results


def parity_stage(stage, *, course_required=True):
    # Run the whole-stage course target once, then use the focused runner
    # where the stage target cannot prove coverage.
    base = ARTIFACTS / 'parity' / stage
    base.mkdir(parents=True, exist_ok=True)
    directory = Path(mkdtemp(prefix='batch-', dir=base))
    passed, records = run_course_stage(stage, 'test', directory, report_cases=True)
    if not passed:
        return not course_required and stage_check(stage, summarize=False)

    log = directory / 'course.log'
    verdicts = set(re.findall(r'^(tests/[^\r\n]+\.t): PASS$', log.read_text(errors='replace'), re.MULTILINE))
    cases = stage_cases(stage)
    results = batch_case_results(verdicts.intersection(cases), records, directory)
    if COURSE_LAYOUT.get('id') == 'v9' and stage == 'pa33':
        results.update(relocated_native_cases(set(cases) - results.keys(), directory))
    remaining = [case for case in cases if case not in results]
    print(f'{stage}: {len(results)}/{len(cases)} fixtures verified in course batch; '
          f'{len(remaining)} require focused checks', flush=True)
    results.update((result['case'], result) for result in run_cases(stage, remaining))
    return report_stage_results(stage, [results[case] for case in cases])


def ownership_complete():
    lines = (ROOT / SETTINGS.get("source_map_path", "docs/port/source-map.tsv")).read_text().splitlines()
    pending = []
    for line in lines[1:]:
        fields = line.split("\t")
        if len(fields) != 3 or not fields[1] or fields[2] != "complete":
            pending.append(fields[0])
            continue
        if not all((ROOT / owner).is_file() for owner in fields[1].split(",")):
            pending.append(fields[0])
    if set(line.split("\t")[0] for line in lines[1:]) != set(manifest()["source_responsibilities"]):
        raise RuntimeError("source ownership census changed")
    if pending:
        print("Incomplete source responsibilities:", ", ".join(pending[:20]))
    return not pending


def completed_stages(limit, *, batch_course=False):
    passed = True
    for number in correctness_numbers(limit):
        stage = f"pa{number}"
        if batch_course and (number <= 33 or number in (37, 38)):
            passed = parity_stage(stage, course_required=number <= 33) and passed
        else:
            passed = stage_check(stage, summarize=False) and passed
            if number <= 33:
                passed = course(stage) and passed
    if limit == 0:
        print("No earlier assignments are due: PASS")
    return 0 if passed else 1


def main():
    global ACTIVE_STAGE
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=["preflight", "stage", "prior", "through", "case",
                                         "preserve", "course", "release", "oracle-self-check"])
    parser.add_argument("stage", nargs="?", default="pa1")
    parser.add_argument("case", nargs="?")
    parser.add_argument("--fresh", action="store_true", help="rerun a successful prior gate instead of reusing exact evidence")
    args = parser.parse_args()
    if args.stage not in {*CORRECTNESS_STAGES, BOOTSTRAP_STAGE}:
        parser.error("stage is not a configured correctness or bootstrap stage")
    ACTIVE_STAGE = int(args.stage[2:])
    if args.mode == "preserve":
        return 0 if preserve(args.stage) else 1
    build()
    preflight()
    if args.mode == "preflight":
        return 0
    if args.mode == "case":
        if args.case not in stage_cases(args.stage):
            parser.error("case is not in the stage inventory")
        result = execute_case(args.stage, args.case)
        print(json.dumps(result, indent=2))
        return 0 if result["passed"] else 1
    if args.mode in ("stage", "oracle-self-check"):
        return 0 if stage_check(args.stage, args.mode == "oracle-self-check") else 1
    if args.mode == "course":
        return 0 if course(args.stage) else 1
    if args.mode == "release":
        passed = all([course(stage, "test-debuginfo") for stage in DEBUG_STAGES])
        return 0 if ownership_complete() and passed else 1
    limit = int(args.stage[2:]) - (1 if args.mode == "prior" else 0)
    if args.mode == "prior" and limit:
        from clone_evidence import cached_gate, evidence_files
        return cached_gate(f"prior-{args.stage}", lambda: completed_stages(limit),
                           lambda: evidence_files(limit), fresh=args.fresh)
    return completed_stages(limit)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RuntimeError, OSError, ValueError, subprocess.SubprocessError) as error:
        print("clone gate infrastructure error:", error, file=sys.stderr)
        sys.exit(2)
