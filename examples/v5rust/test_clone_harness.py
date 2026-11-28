"""Tests for guarantees on which automatic progression depends."""
import contextlib
import io
import json
import resource
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import clone_adapter
import clone_bootstrap
import clone_check
import clone_common
import rust_audit


class RustAuditTests(unittest.TestCase):
    def inspect(self, source, name="dev/src/sema/example.rs"):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            file = root / name
            file.parent.mkdir(parents=True)
            file.write_text(source)
            return rust_audit.inspect_file(file, root, {})[0]

    def test_nested_comments_and_raw_strings_do_not_create_functions(self):
        text = '/* outer /* fn hidden() { */ inner */\nfn visible() {\n let _s = r###"fn fake() { }"###;\n}\n'
        self.assertEqual(self.inspect(text), [])

    def test_reviewed_host_bytes_allow_data_only_in_the_protected_module(self):
        text = 'pub const DATA: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/cppgm-host-macros"));\n'
        name = "dev/bin/builtin_host_configuration.rs"
        self.assertEqual(self.inspect(text, name), [])
        self.assertTrue(self.inspect(text, "dev/bin/other.rs"))
        self.assertTrue(self.inspect(text.replace("cppgm-host-macros", "arbitrary.rs"), name))
        self.assertTrue(self.inspect(text.replace("include_bytes!", "include!"), name))

    def test_function_limit_counts_code_and_excludes_comments(self):
        self.assertEqual(self.inspect("fn f() {\n" + "// comment\n" * 300 + "}\n"), [])
        findings = self.inspect("fn f() {\n" + "let _x = 1;\n" * 239 + "}\n")
        self.assertTrue(any("241 code lines" in item for item in findings))

    def test_phase_environment_import_and_alias_are_rejected(self):
        self.assertTrue(self.inspect("use std::env as settings;\n"))
        self.assertTrue(self.inspect('fn f() { let _ = option_env!("HOME"); }\n'))
        self.assertTrue(self.inspect("use std::{env as settings};\n"))
        self.assertTrue(self.inspect("use std::env;\n", "dev/src/driver/options.rs"))

    def test_backend_does_not_depend_on_parser_or_sema(self):
        self.assertTrue(self.inspect("use crate::sema::Facts;\n", "dev/src/native/select.rs"))
        self.assertTrue(self.inspect("use crate::{syntax::Tree};\n", "dev/src/opt/fold.rs"))
        self.assertEqual(self.inspect("use crate::lowir::Program;\n", "dev/src/native/select.rs"), [])

    def test_unsafe_and_mechanical_fragments_are_rejected(self):
        self.assertTrue(self.inspect("fn f() { unsafe {} }\n"))
        self.assertTrue(self.inspect("fn f() {}\n", "dev/src/sema/part1.rs"))

    def test_nested_function_and_closure_are_audited(self):
        text = "fn f() { let _c = || {\n" + "let _x = 1;\n" * 241 + "}; }\n"
        self.assertTrue(any("function/closure" in item for item in self.inspect(text)))

    def test_dispatch_extension_requires_real_match_arms(self):
        ordinary = "fn f() {\n" + "let _x = 1;\n" * 250 + "}\n"
        self.assertTrue(self.inspect(ordinary))
        dispatch = "fn f() {\nmatch 0 {\n" + "".join(f"{i} => {{\n" + "let _x = 1;\n" * 30 + "},\n" for i in range(8)) + "_ => {}\n}\n}\n"
        self.assertEqual(self.inspect(dispatch), [])


class BatchedParityTests(unittest.TestCase):
    def test_driver_comparison_uses_the_same_host_headers_for_both_compilers(self):
        default = '--gcc-install-dir=/validation/gcc'
        explicit = '--gcc-install-dir=/fixture/gcc'
        with tempfile.TemporaryDirectory() as directory, \
                patch.dict(clone_adapter.SETTINGS, {'validation_gcc_install_dir': '/validation/gcc'}), \
                patch.dict('os.environ', {'V5RUST_TRACE': str(Path(directory) / 'trace.jsonl')}), \
                patch.object(clone_adapter, 'run', return_value=(0, b'', b'')) as run:
            clone_adapter.compare_invocation(clone_adapter.DRIVER_TOOL, ['-E'], b'', {})
            clone_adapter.compare_invocation(clone_adapter.DRIVER_TOOL, [explicit, '-E'], b'', {})
        self.assertEqual([call.args[0][1:] for call in run.call_args_list],
                         [[default, '-E'], [default, '-E'], [explicit, '-E'], [explicit, '-E']])

    def test_v9_configures_course_supervisor_and_wasm_tools(self):
        with patch.object(clone_common, 'COURSE_LAYOUT', {'id': 'v9'}), \
                patch.object(clone_common, 'REFERENCE', Path('/oracle')), \
                patch.object(clone_common, 'ROOT', Path('/checkout')), \
                patch.object(clone_common, 'DRIVER_TOOL', 'cppgm'), \
                patch.dict(clone_common.SETTINGS, {'validation_path': '/configured/tools'}):
            env = clone_common.clean_env()
            self.assertEqual(env['CPPGM_TEST_SUPERVISOR'], '/oracle/dev/cppgm')
            self.assertEqual(env['CPPGM_DRIVER_REF_APP'], '/oracle/dev/cppgm')
            self.assertEqual(env['PATH'], '/checkout/obj/wasm-tools/bin:/configured/tools')
            self.assertIn(f'CPPGM_TEST_APP={clone_check.CONTROL / "bin/lowir2native"}',
                          clone_check.routes('pa37'))

    def test_receipts_identify_stdin_and_reject_ambiguous_paths(self):
        root = Path('/checkout/pa1')
        first = str(root / 'tests/first.t')
        second = str(root / 'tests/second.t')
        self.assertEqual(clone_adapter.invocation_case([], first, [], root), 'tests/first.t')
        self.assertEqual(clone_adapter.invocation_case([first], None, [], root), 'tests/first.t')
        self.assertEqual(clone_adapter.invocation_case([first + '.1', first + '.2'], None, [], root),
                         'tests/first.t')
        obj = str(root / 'tests/first.my.batch-123.1.obj')
        self.assertEqual(clone_adapter.invocation_case([obj], None, [], root, 'batch-123'), 'tests/first.t')
        self.assertIsNone(clone_adapter.invocation_case([first, second], None, [], root))
        self.assertIsNone(clone_adapter.invocation_case([first], None, [Path(first)], root))
        self.assertIsNone(clone_adapter.invocation_case([], '/different/tests/first.t', [], root))

    def test_batch_credits_only_fixtures_with_assertions_and_receipts(self):
        cases = ['tests/proven.t', 'tests/no-comparison.t', 'tests/no-verdict.t', 'tests/missing-anchor.t']
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)

            def batch(stage, target, directory, *, report_cases):
                self.assertEqual((stage, target, report_cases), ('pa1', 'test', True))
                (directory / 'course.log').write_text('tests/proven.t: PASS\ntests/no-comparison.t: PASS\n')
                return True, [{'case': cases[0], 'match': True}, {'case': cases[2], 'match': True}]

            def focused(stage, case, self_check):
                self.assertEqual(stage, 'pa1')
                self.assertFalse(self_check)
                return {'case': case, 'passed': case != cases[3], 'trace': 'trace', 'log': 'log'}

            with patch.object(clone_check, 'ARTIFACTS', root), \
                    patch.object(clone_check, 'stage_cases', return_value=cases), \
                    patch.object(clone_check, 'run_course_stage', side_effect=batch), \
                    patch.object(clone_check, 'file_digest', return_value='hash'), \
                    patch.object(clone_check, 'execute_case', side_effect=focused) as runner, \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertFalse(clone_check.parity_stage('pa1'))
            self.assertCountEqual([call.args[1] for call in runner.call_args_list], cases[1:])
            report = json.loads((root / 'results/pa1.json').read_text())
            self.assertEqual([row['case'] for row in report['results']], cases)
            receipt = Path(report['results'][0]['trace'])
            self.assertEqual(json.loads(receipt.read_text()), {'case': cases[0], 'match': True})

    def test_batch_failure_stops_stage(self):
        with tempfile.TemporaryDirectory() as temp, \
                patch.object(clone_check, 'ARTIFACTS', Path(temp)), \
                patch.object(clone_check, 'run_course_stage', return_value=(False, [])), \
                patch.object(clone_check, 'execute_case') as focused:
            self.assertFalse(clone_check.parity_stage('pa1'))
            focused.assert_not_called()

    def test_optional_course_failure_uses_the_original_focused_gate(self):
        with tempfile.TemporaryDirectory() as temp, \
                patch.object(clone_check, 'ARTIFACTS', Path(temp)), \
                patch.object(clone_check, 'run_course_stage', return_value=(False, [])), \
                patch.object(clone_check, 'stage_check', return_value=True) as focused:
            self.assertTrue(clone_check.parity_stage('pa37', course_required=False))
            focused.assert_called_once_with('pa37', summarize=False)

    def test_course_rejects_run_specific_failure_marker(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)

            def run(*args, **kwargs):
                (root / '.test_failed.batch-123').touch()
                return 0, b'', b''

            with patch.object(clone_common, 'run', side_effect=run):
                self.assertFalse(clone_common.run_course(
                    ['make', 'test'], cwd=root, artifacts=root / 'evidence',
                    env={'CPPGM_TEST_RUN_ID': 'batch-123'}))


class StageInventoryTests(unittest.TestCase):
    def test_build_hook_requires_all_reviewed_inputs_and_default_entry(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "dev").mkdir()
            (root / "dev/build.rs").touch()
            reviewed = {name: "hash" for name in ("dev/build.rs",
                        "dev/build_support/host_configuration.rs",
                        "dev/bin/builtin_host_configuration.rs")}
            with patch.object(clone_check, "ROOT", root):
                clone_check.build_script_policy({"protected": reviewed}, {})
                for name in reviewed:
                    with self.assertRaises(RuntimeError):
                        clone_check.build_script_policy({"protected": {k: v for k, v in reviewed.items() if k != name}}, {})
                with self.assertRaises(RuntimeError):
                    clone_check.build_script_policy({"protected": reviewed}, {"package": {"build": "other.rs"}})

    def test_discovery_adds_cases_once_and_keeps_missing_frozen_anchors(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ["general/existing.t", "controls/extra.t", "controls/ignored.cpp",
                         "debuginfo/executable/debug.t"]:
                path = root / "pa20/tests" / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.touch()
            frozen = ["tests/general/missing.t", "tests/general/existing.t"]
            with patch.object(clone_check, "ROOT", root), \
                    patch.object(clone_check, "manifest", return_value={"stages": {"pa20": frozen}}):
                self.assertEqual(clone_check.stage_cases("pa20"),
                                 [*frozen, "tests/controls/extra.t"])

    def test_supplemental_failure_is_executed_reported_and_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            cases = ["tests/general/frozen.t", "tests/controls/extra.t"]
            for case in cases:
                path = root / "pa20" / case
                path.parent.mkdir(parents=True, exist_ok=True)
                path.touch()
            output = io.StringIO()
            def execute(stage, case, self_check):
                self.assertEqual(stage, "pa20")
                self.assertTrue(self_check)
                return {"case": case, "passed": case == cases[0], "trace": "trace", "log": "log"}
            with patch.object(clone_check, "ROOT", root), \
                    patch.object(clone_check, "ARTIFACTS", root / "artifacts"), \
                    patch.object(clone_check, "manifest", return_value={"stages": {"pa20": cases[:1]}}), \
                    patch.object(clone_check, "file_digest", return_value="hash"), \
                    patch.object(clone_check, "execute_case", side_effect=execute) as check, \
                    contextlib.redirect_stdout(output):
                self.assertFalse(clone_check.stage_check("pa20", self_check=True))
            self.assertEqual(check.call_count, 2)
            report = json.loads((root / "artifacts/results/pa20.json").read_text())
            self.assertEqual([row["case"] for row in report["results"]], cases)
            self.assertIn("clone/pa20/tests/controls/extra.t: FAIL (0/1)", output.getvalue())
            self.assertIn("===== TEST SUMMARY: 1 / 2 TESTS PASSED =====", output.getvalue())
            # The same identity mechanism used for frozen cases must require a
            # newly passing supplemental case on later turns as well.
            (root / "state.json").write_text(json.dumps({"lastTestStatus": {"stages": [{
                "name": "pa20", "targets": [{"name": "clone/pa20/" + cases[1], "status": "pass"}]}]}}))
            (root / "last-test.log").write_text(output.getvalue())
            with patch.object(clone_check, "manifest", return_value={"stages": {}}), \
                    patch.dict(clone_check.SETTINGS, {"state_dir": directory}), \
                    contextlib.redirect_stdout(io.StringIO()):
                self.assertFalse(clone_check.preserve("pa20"))


class CaseRelocationTests(unittest.TestCase):
    old = "clone/pa26/tests/general/old.t"
    new = "clone/pa26/tests/general/new.t"
    future = "clone/pa32/tests/host/o1/new.t"

    def preserve(self, replacement, current, required=None):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "state.json").write_text(json.dumps({"lastTestStatus": {"stages": [{
                "name": "pa26", "targets": [{"name": required or self.old, "status": "pass"}]}]}}))
            (root / "last-test.log").write_text(f"{current}: PASS (1/1)\n")
            stage, case = replacement.removeprefix("clone/").split("/", 1)
            frozen = {"stages": {stage: [case]},
                      "case_identity_relocations": {self.old: replacement}}
            with patch.object(clone_check, "manifest", return_value=frozen), \
                    patch.dict(clone_check.SETTINGS, {"state_dir": directory}), \
                    contextlib.redirect_stdout(io.StringIO()):
                return clone_check.preserve("pa26")

    def test_renamed_case_still_must_pass(self):
        self.assertTrue(self.preserve(self.new, self.new))
        self.assertFalse(self.preserve(self.new, "clone/pa26/tests/general/other.t"))

    def test_unmapped_historical_identity_remains_required(self):
        self.assertFalse(self.preserve(self.new, self.new, required="legacy/unmapped"))

    def test_reviewed_move_is_required_at_its_new_stage(self):
        self.assertTrue(self.preserve(self.future, self.new))
        frozen = {"stages": {"pa32": ["tests/host/o1/new.t"]},
                  "case_identity_relocations": {self.old: self.future}}
        self.assertEqual(clone_check.case_relocations(frozen)[self.old], self.future)

    def test_invalid_destinations_and_cycles_are_rejected(self):
        for mapping in [{self.old: self.new}, {self.old: self.old},
                        {self.old: self.future, self.future: self.old},
                        {self.old: "clone/pa32/tests/../new.t"}]:
            with self.subTest(mapping=mapping), self.assertRaises(ValueError):
                clone_check.case_relocations({"stages": {}, "case_identity_relocations": mapping})


class ComparisonTests(unittest.TestCase):
    def compare_stack(self, outcomes, arguments=(), runner=None):
        with tempfile.TemporaryDirectory() as directory:
            trace = Path(directory) / "trace.jsonl"
            with patch.dict("os.environ", {"V5RUST_TRACE": str(trace)}), \
                    patch.object(clone_adapter.resource, "getrlimit", return_value=(8 << 20, resource.RLIM_INFINITY)), \
                    patch.object(clone_adapter, "run", side_effect=runner or outcomes) as run:
                result = clone_adapter.compare_invocation("cppgm++", list(arguments), b"input", {})
            return result, json.loads(trace.read_text()), run.call_args_list

    def test_stack_cutoff_difference_requires_successful_exact_retry(self):
        left = (1, b"", b"ERROR: input.cpp:1:100: constructs nested too deeply\n")
        right = (1, b"", b"ERROR: input.cpp:1:200: constructs nested too deeply\n")
        result, receipt, calls = self.compare_stack([left, right, (0, b"tree", b""), (0, b"tree", b"")])
        self.assertEqual(result, right)
        self.assertTrue(receipt["match"])
        self.assertEqual(receipt["initial_differences"], ["stderr"])
        self.assertTrue(receipt["stack_qualification"]["passed"])
        self.assertEqual([c.kwargs.get("stack_limit_bytes") for c in calls], [None, None, 16 << 20, 16 << 20])

    def test_one_sided_guard_can_qualify_but_original_candidate_bytes_remain(self):
        guard = (1, b"", b"ERROR: input.cpp:1:100: constructs nested too deeply\n")
        success = (0, b"tree", b"")
        for left, right in ((guard, success), (success, guard)):
            with self.subTest(left=left):
                result, receipt, _ = self.compare_stack([left, right, success, success])
                self.assertTrue(receipt["match"])
                self.assertEqual(result, right)

    def test_normal_rejections_and_abnormal_exits_do_not_qualify(self):
        guard = (1, b"", b"ERROR: input.cpp:1:100: constructs nested too deeply\n")
        for result in [(1, b"", b"ERROR: input.cpp:1:100: syntax error\n"),
                       (1, b"", b"ERROR: input.cpp:1:100: syntax error; constructs nested too deeply\n"),
                       *[(code, b"", guard[2]) for code in (-6, 70, 86, 101, 124, 125)]]:
            with self.subTest(result=result):
                _, receipt, calls = self.compare_stack([guard, result])
                self.assertFalse(receipt["match"])
                self.assertNotIn("stack_qualification", receipt)
                self.assertEqual(len(calls), 2)

    def test_elevated_success_still_requires_stream_counter_and_artifact_equality(self):
        guard = (1, b"", b"ERROR: input.cpp:1:100: constructs nested too deeply\n")
        for actual in [(0, b"wrong", b""), (0, b"tree", b"wrong\n"),
                       (0, b"tree", b"cppgm++ stats input.cpp: tokens=2\n"),
                       (1, b"", b"syntax error\n"), (101, b"", b"panic\n"),
                       (124, b"", b"timeout\n"), (-11, b"", b"signal\n")]:
            with self.subTest(actual=actual):
                _, receipt, calls = self.compare_stack([guard, guard, (0, b"tree", b""), actual])
                self.assertFalse(receipt["match"])
                self.assertIn("stack-qualification-failed", receipt["differences"])
                self.assertEqual(len(calls), 4)
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "tree.ast"
            output.write_bytes(b"before")
            values = [b"original-oracle", b"original-candidate", b"higher-oracle", b"higher-wrong"]
            def run(*args, **kwargs):
                self.assertEqual(output.read_bytes(), b"before")
                output.write_bytes(values.pop(0))
                return guard if len(values) >= 2 else (0, b"", b"")
            _, receipt, _ = self.compare_stack([], ["-o", str(output)], runner=run)
            self.assertFalse(receipt["match"])
            self.assertEqual(output.read_bytes(), b"original-candidate")

    def test_persistent_guard_is_bounded_and_fails_even_when_original_bytes_match(self):
        guard = (1, b"", b"ERROR: input.cpp:1:100: constructs nested too deeply\n")
        _, receipt, calls = self.compare_stack([guard] * 8)
        self.assertFalse(receipt["match"])
        self.assertEqual([c.kwargs["stack_limit_bytes"] for c in calls[2:]],
                         [16 << 20, 16 << 20, 32 << 20, 32 << 20, 64 << 20, 64 << 20])

    def test_qualified_artifacts_and_evidence_preserve_original_candidate_output(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "tree.ast"
            trace = Path(directory) / "trace.jsonl"
            output.write_bytes(b"before")
            values = [b"guard-oracle", b"guard-candidate", b"same", b"same"]
            guard = (1, b"", b"ERROR: input.cpp:1:100: constructs nested too deeply\n")
            def run(*args, **kwargs):
                self.assertEqual(output.read_bytes(), b"before")
                output.write_bytes(values.pop(0))
                return guard if len(values) >= 2 else (0, b"", b"")
            with patch.dict("os.environ", {"V5RUST_TRACE": str(trace)}), \
                    patch.object(clone_adapter.resource, "getrlimit", return_value=(8 << 20, resource.RLIM_INFINITY)), \
                    patch.object(clone_adapter, "run", side_effect=run):
                result = clone_adapter.compare_invocation("cppgm++", ["-o", str(output)], b"", {})
            receipt = json.loads(trace.read_text())
            self.assertTrue(receipt["match"])
            self.assertEqual(result, guard)
            self.assertEqual(output.read_bytes(), b"guard-candidate")
            evidence = Path(receipt["stack_qualification"]["evidence"])
            self.assertEqual((evidence / "candidate.initial.stderr").read_bytes(), guard[2])
            self.assertEqual((evidence / str(16 << 20) / "output-0.candidate").read_bytes(), b"same")

    def test_hard_stack_limit_prevents_unavailable_qualification(self):
        guard = (1, b"", b"ERROR: input.cpp:1:100: constructs nested too deeply\n")
        with tempfile.TemporaryDirectory() as directory:
            trace = Path(directory) / "trace.jsonl"
            with patch.dict("os.environ", {"V5RUST_TRACE": str(trace)}), \
                    patch.object(clone_adapter.resource, "getrlimit", return_value=(8 << 20, 8 << 20)), \
                    patch.object(clone_adapter, "run", side_effect=[guard, guard]) as run:
                clone_adapter.compare_invocation("cppgm++", [], b"", {})
            receipt = json.loads(trace.read_text())
            self.assertFalse(receipt["match"])
            self.assertEqual(receipt["stack_qualification"]["attempts"], [])
            self.assertEqual(run.call_count, 2)

    def test_child_stack_limit_does_not_change_parent_limit(self):
        before = resource.getrlimit(resource.RLIMIT_STACK)
        # This is a subprocess unit test, independent of local run settings.
        # In CI the configured checkout/reference paths need not exist.
        with tempfile.TemporaryDirectory() as directory:
            result = clone_common.run([sys.executable, "-c",
                                      "import resource;print(resource.getrlimit(resource.RLIMIT_STACK)[0])"],
                                     cwd=Path(directory), stack_limit_bytes=before[0])
        self.assertEqual(result[0], 0)
        self.assertEqual(int(result[1]), before[0])
        self.assertEqual(resource.getrlimit(resource.RLIMIT_STACK), before)

    def test_only_runtime_measurements_are_excluded_from_stats(self):
        left = b"lowir2native_stats code_bytes=19 select_ms=0.1 peak_rss_kb=100\n"
        right = b"lowir2native_stats code_bytes=19 select_ms=0.9 peak_rss_kb=200\n"
        self.assertEqual(clone_adapter.comparable_stderr(left), clone_adapter.comparable_stderr(right))
        self.assertNotEqual(clone_adapter.comparable_stderr(left), clone_adapter.comparable_stderr(right.replace(b"=19", b"=20")))
        self.assertEqual(clone_adapter.comparable_stderr(b"ERROR select_ms=0.1\n"), b"ERROR select_ms=0.1\n")

    def test_optimizer_stats_preserve_counters_and_normalize_only_measurements(self):
        for prefix in (b"pa32_opt_stats ", b"lowiropt_stats "):
            with self.subTest(prefix=prefix):
                left = prefix + b"functions=1 folded=2 optimize_ms=0.079 parse_ms=1e-3 peak_rss_kb=100\n"
                right = prefix + b"functions=1 folded=2 optimize_ms=0.473 parse_ms=0.4 peak_rss_kb=200\n"
                self.assertEqual(clone_adapter.invocation_differences(
                    (0, b"", left), (0, b"", right), {"out": b"ir"}, {"out": b"ir"}), [])
                for changed in (right.replace(b"folded=2", b"folded=3"),
                                right.replace(b"parse_ms", b"read_ms"),
                                right.replace(b"=0.473", b"=unknown"),
                                right.replace(b"=0.473", b"=0.473oops")):
                    self.assertEqual(clone_adapter.invocation_differences(
                        (0, b"", left), (0, b"", changed), {}, {}), ["stderr"])
                self.assertEqual(clone_adapter.invocation_differences(
                    (0, b"", left), (0, b"", right), {"out": b"ir"}, {"out": b"wrong"}), ["out"])
        for diagnostic in (b"ERROR pa32_opt_stats optimize_ms=0.1\n",
                           b"pa32_opt_stats: optimize_ms=0.1\n"):
            self.assertEqual(clone_adapter.comparable_stderr(diagnostic), diagnostic)

    def test_optimizer_stats_receipt_keeps_raw_measurements(self):
        expected = b"pa32_opt_stats functions=1 folded=2 optimize_ms=0.1 peak_rss_kb=100\n"
        actual = expected.replace(b"=0.1", b"=0.9").replace(b"=100", b"=200")
        with tempfile.TemporaryDirectory() as directory:
            trace = Path(directory) / "trace.jsonl"
            with patch.dict("os.environ", {"V5RUST_TRACE": str(trace)}), \
                    patch.object(clone_adapter, "run", side_effect=[(0, b"", expected), (0, b"", actual)]):
                result = clone_adapter.compare_invocation("lowiropt", ["-O1", "--stats"], b"", {})
            receipt = json.loads(trace.read_text())
        self.assertTrue(receipt["match"])
        self.assertEqual(result[2], actual)
        self.assertEqual(receipt["statistics"], {
            "oracle": [expected.decode().strip()], "candidate": [actual.decode().strip()]})

    def test_complete_bytes_exit_and_stderr_are_required(self):
        with tempfile.TemporaryDirectory() as directory:
            trace = Path(directory) / "trace.jsonl"
            with patch.dict("os.environ", {"V5RUST_TRACE": str(trace)}):
                with patch.object(clone_adapter, "run", side_effect=[(1, b"", b"reject\n"), (1, b"", b"wrong\n")]):
                    clone_adapter.compare_invocation("pptoken", [], b"bad", {})
            result = json.loads(trace.read_text())
            self.assertFalse(result["match"])
            self.assertEqual(result["differences"], ["stderr"])

    def test_standalone_stats_exclude_storage_but_preserve_work_and_names(self):
        for prefix, storage in [(b"preproc stats primary.cpp: ", b"arena_bytes"),
                                (b"lowir stats: ", b"name_arena_bytes"),
                                (b"abimangle stats: ", b"arena_bytes")]:
            with self.subTest(prefix=prefix):
                left = prefix + b"source_bytes=223 " + storage + b"=16384 parse_ms=0.1 peak_rss_kb=100\n"
                right = prefix + b"source_bytes=223 " + storage + b"=0 parse_ms=0.9 peak_rss_kb=200\n"
                normalized = clone_adapter.comparable_stderr(left)
                self.assertEqual(normalized, clone_adapter.comparable_stderr(right))
                for before, after in [(b"source_bytes=223", b"source_bytes=224"),
                                      (storage, b"other_storage"), (prefix, b"ERROR ")]:
                    self.assertNotEqual(normalized, clone_adapter.comparable_stderr(right.replace(before, after)))

    def test_storage_measurements_in_diagnostics_remain_exact(self):
        for line in [b"ERROR arena_bytes=16384\n", b"preproc error: arena_bytes=16384\n",
                     b"unknown stats: arena_bytes=16384\n"]:
            self.assertEqual(clone_adapter.comparable_stderr(line), line)

    def test_abi_graph_storage_is_measured_but_work_is_exact(self):
        left = b"abimangle stats: peak_graph_nodes=4 peak_graph_bytes=20608 output_bytes=5\n"
        right = left.replace(b"=20608", b"=248")
        normalized = clone_adapter.comparable_stderr(left)
        self.assertEqual(normalized, clone_adapter.comparable_stderr(right))
        for before, after in [(b"nodes=4", b"nodes=5"), (b"output_bytes=5", b"output_bytes=6"),
                              (b"peak_graph_bytes", b"other_graph_bytes"),
                              (b"=248", b"=unknown"), (b"=248", b"=248oops")]:
            self.assertNotEqual(normalized, clone_adapter.comparable_stderr(right.replace(before, after)))
        for prefix in [b"ERROR ", b"unknown stats: ", b"lowir stats: "]:
            line = prefix + b"peak_graph_bytes=20608\n"
            self.assertEqual(clone_adapter.comparable_stderr(line), line)

    def test_abi_stats_receipt_retains_raw_graph_storage(self):
        expected = b"abimangle stats: peak_graph_nodes=4 peak_graph_bytes=20608\n"
        actual = expected.replace(b"=20608", b"=248")
        with tempfile.TemporaryDirectory() as directory:
            trace = Path(directory) / "trace.jsonl"
            with patch.dict("os.environ", {"V5RUST_TRACE": str(trace)}), \
                    patch.object(clone_adapter, "run", side_effect=[(0, b"name", expected), (0, b"name", actual)]):
                result = clone_adapter.compare_invocation("abimangle", ["--stats"], b"type int\n", {})
            receipt = json.loads(trace.read_text())
            self.assertTrue(receipt["match"])
            self.assertEqual(receipt["statistics"], {
                "oracle": [expected.decode().strip()], "candidate": [actual.decode().strip()]})
            self.assertEqual(result[2], actual)

    def test_preproc_stats_receipt_retains_raw_storage_when_comparison_passes(self):
        expected = b"preproc stats primary.cpp: source_tokens=24 arena_bytes=16384\n"
        actual = b"preproc stats primary.cpp: source_tokens=24 arena_bytes=0\n"
        with tempfile.TemporaryDirectory() as directory:
            trace = Path(directory) / "trace.jsonl"
            with patch.dict("os.environ", {"V5RUST_TRACE": str(trace)}):
                with patch.object(clone_adapter, "run", side_effect=[(0, b"tokens", expected), (0, b"tokens", actual)]):
                    result = clone_adapter.compare_invocation("preproc", [], b"", {})
            receipt = json.loads(trace.read_text())
            self.assertTrue(receipt["match"])
            self.assertEqual(receipt["differences"], [])
            self.assertEqual(receipt["statistics"], {
                "oracle": [expected.decode().strip()], "candidate": [actual.decode().strip()]})
            self.assertEqual(result[2], actual)

    def test_unimplemented_does_not_match_rejection(self):
        with tempfile.TemporaryDirectory() as directory:
            trace = Path(directory) / "trace.jsonl"
            with patch.dict("os.environ", {"V5RUST_TRACE": str(trace)}):
                with patch.object(clone_adapter, "run", side_effect=[(1, b"", b""), (86, b"", b"")]):
                    clone_adapter.compare_invocation("pptoken", [], b"", {})
            self.assertIn("abnormal-or-incomplete", json.loads(trace.read_text())["differences"])

    def test_original_output_is_restored_before_candidate_and_candidate_is_kept(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "test.o"
            output.write_bytes(b"original")
            trace = Path(directory) / "trace.jsonl"
            calls = []
            def compile_stub(*_args, **_kwargs):
                self.assertEqual(output.read_bytes(), b"original")
                value = b"oracle" if not calls else b"candidate"
                output.write_bytes(value)
                calls.append(value)
                return 0, b"", b""
            with patch.dict("os.environ", {"V5RUST_TRACE": str(trace)}):
                with patch.object(clone_adapter, "run", side_effect=compile_stub):
                    clone_adapter.compare_invocation("cppgm++", ["-o", str(output)], b"", {})
            self.assertEqual(output.read_bytes(), b"candidate")
            self.assertFalse(json.loads(trace.read_text())["match"])

    def test_identity_swap_fails_even_with_equal_counts(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "state.json").write_text(json.dumps({"lastTestStatus": {"stages": [{
                "name": "pa1", "targets": [{"name": "clone/pa1/a", "status": "pass"}]}]}}))
            (root / "last-test.log").write_text("clone/pa1/b: PASS (1/1)\nclone/pa1/a: FAIL (0/1)\n")
            with patch.object(clone_check, "manifest", return_value={"stages": {}}), patch.dict(clone_check.SETTINGS, {"state_dir": directory}), contextlib.redirect_stdout(io.StringIO()):
                self.assertFalse(clone_check.preserve("pa1"))

    def test_bootstrap_requires_object_inventory_and_all_tool_hashes(self):
        original = {"exit": 0, "objects": {"a.o": "x"}, "binaries": {"cppgm++": "y"}}
        self.assertTrue(clone_bootstrap.compare(original, dict(original)))
        self.assertFalse(clone_bootstrap.compare(original, {**original, "objects": {"a.o": "x", "extra.o": "z"}}))
        self.assertFalse(clone_bootstrap.compare(original, {**original, "binaries": {"cppgm++": "different"}}))

    def test_bootstrap_seed_alias_reuses_the_frozen_executable(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            reference = base / 'reference'
            driver = reference / 'dev' / clone_bootstrap.DRIVER_TOOL
            driver.parent.mkdir(parents=True)
            driver.touch()
            with patch.object(clone_bootstrap, 'BASE', base), \
                    patch.object(clone_bootstrap, 'REFERENCE', reference):
                seed = clone_bootstrap.pinned_seed()
                self.assertEqual(seed, base / 'pinned-seed')
                self.assertEqual(seed.readlink(), driver)
                self.assertEqual(clone_bootstrap.pinned_seed(), seed)

    def test_matching_compiler_bytes_do_not_excuse_course_checker_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            def check_stub(*_args, **kwargs):
                self.assertEqual(kwargs["env"]["KEEP_GOING"], "0")
                trace = Path(kwargs["env"]["V5RUST_TRACE"])
                trace.write_text((json.dumps({"match": True}) + "\n") * 4)
                return 2, b"", b"native O2 lost a post-call direct field load\n"
            with patch.object(clone_check, "ARTIFACTS", Path(directory)):
                with patch.object(clone_check, "run", side_effect=check_stub):
                    result = clone_check.execute_case(
                        "pa33", "tests/regression/controls/459-parameter-address-folding.t")
            self.assertFalse(result["passed"])
            self.assertEqual(result["course_exit"], 2)

    def test_course_honors_failure_markers_and_counts_even_with_exit_zero(self):
        for code, marker, counts, expected in [
            (0, False, "2 2\n3 3\n", True), (0, True, "2 2\n", False),
            (0, False, "1 2\n", False), (0, False, "invalid\n", False),
            (1, False, "2 2\n", False),
        ]:
            with self.subTest(code=code, marker=marker, counts=counts), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                # A stale failure must not poison a later successful run.
                (root / ".test_failed").touch()
                def course_stub(*_args, **kwargs):
                    self.assertFalse((root / ".test_failed").exists())
                    if marker:
                        (root / ".test_failed").touch()
                    Path(kwargs["env"]["CPPGM_TEST_COUNTS_FILE"]).write_text(counts)
                    return code, b"course output\n", b""
                with patch.object(clone_common, "run", side_effect=course_stub):
                    self.assertEqual(clone_common.run_course(
                        ["make", "test"], cwd=root, artifacts=root / "evidence"), expected)

    def test_rebuilt_suites_include_debug_and_bind_all_helpers_to_rebuilt_tools(self):
        with patch.object(clone_bootstrap, "run_course", return_value=True) as check:
            self.assertTrue(clone_bootstrap.rebuilt_suites())
        self.assertEqual(check.call_count, 36)
        debug_stages = []
        for call in check.call_args_list:
            command = call.args[0]
            if "test-debuginfo" in command:
                debug_stages.append(call.kwargs["cwd"].name)
            for variable, tool in [("CPPGM_CPPGM_APP", "cppgm++"),
                                   ("CPPGM_LOWIROPT_APP", "lowiropt"),
                                   ("CPPGM_LOWIR2NATIVE_APP", "lowir2native")]:
                self.assertIn(variable + "=" + str(clone_bootstrap.BINS / (tool + "-self")), command)
        self.assertEqual(debug_stages, ["pa8", "pa32", "pa33"])
        with patch.object(clone_bootstrap, "run_course", side_effect=[True] * 33 + [False]):
            self.assertFalse(clone_bootstrap.rebuilt_suites())

    def test_final_bootstrap_requires_current_rust_release_checks(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(clone_bootstrap, "ARTIFACTS", Path(directory)):
                with patch.object(clone_bootstrap, "run", return_value=(1, b"", b"debug regression")) as check:
                    with patch.object(clone_bootstrap, "generation") as generation:
                        self.assertFalse(clone_bootstrap.final())
                        generation.assert_not_called()
            self.assertEqual(check.call_args.args[0][-2:], ["release", "pa34"])


if __name__ == "__main__":
    unittest.main()
