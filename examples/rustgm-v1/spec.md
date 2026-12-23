# RustGM V1 implementation specification

Build the RustGM student compiler from PA1 through the final assignment in `export.json` for
x86_64-unknown-linux-gnu. The released assignment handouts, fixtures, and
expected outputs define the acceptance boundary. Use the included Rust 1.98.0
Reference for language interpretation and `shared/lowir.md` for the backend
interface. Keep the compiler and its necessary libraries in `src/`.

Make the student compiler as fast and memory-efficient as possible on real Rust
workloads while preserving all required behavior. Compile time, peak memory,
and scaling are architecture requirements from PA1 onward. Build new
capabilities on representations and algorithms that support those requirements
as the compiler grows.

## Course contracts

- Preserve the assignment folders, fixture inputs, manifests, testing and
  bootstrap scripts, toolchain, and backend pins. Correct an existing reference
  sidecar when independent evidence establishes a course defect. Record the
  affected sidecar, reduced reproducer, applicable Rust or LowIR rule, and
  pinned assignment export revision in the stage notes. Rerun the affected
  suite with the correction and retain the result. Keep additional tests in
  `student.tests/`.
- Implement the language behavior generically in the student compiler. Use
  Rust and Cargo to build the compiler, the locked CPPGM backend for the
  published LowIR handoff, and system tools where the assignment authorizes
  them. Host rustc, tool outputs and reference files are evidence, never the
  implementation of a student compiler mode.
- Preserve source spans, diagnostics, process status, deterministic outputs,
  and prior assignment behavior. Keep stage-specific diagnostics and semantic
  rules at the narrowest owner with enough context to implement them correctly.

## Compiler architecture and performance

- Use the pinned Rust 1.98.0 formatter and 2024 style for every Rust
  file in `src/`. The file audit checks formatting before counting code
  lines. Run the supplied `rustgm-check.py` with `fmt` to apply the same
  rules and `fmt --check` to check without editing. Do not use formatting
  exemptions or packed lines to evade size limits.
- Keep Rust source within the RustGM audit's code-line limits. Implementation
  files default to 3,000, interface files to 2,400, and model files to 1,800.
  Use `notes/rust-module-roles.json` to record interface and model roles by
  path under `src/`. Functions, closures, and macro definitions have a
  240-line limit, or 360 for dispatch with a match of at least eight arms.
  Split large files and definitions along compiler responsibilities.
- Put parsing, name resolution, inference, ownership, lowering, crate
  metadata, and target/library integration behind explicit boundaries as the
  assignments introduce them. Pass typed results forward and record semantic
  facts once at their owning phase. Keep completion and invalidation local
  to the relevant dependencies.
- Read source into reusable byte buffers. Represent tokens and diagnostics
  with compact spans, and make token production incremental where the
  language permits. Parse each input once and retain reusable syntax for
  deferred work such as macro expansion and generic instantiation.
- Keep hot records compact and store uncommon payloads separately. Use
  stable IDs, dense storage, interning, and reusable scratch buffers where
  they reduce copying, allocation, or lookup cost. Inspect record sizes,
  allocation counts, and lifetimes when changing a representation that
  scales with source or IR size. Release intermediate data after its last
  consumer.
- Keep routine work proportional to the input and the facts it requires.
  Index lookups by scope and identity. Share canonical types and reuse
  completed resolution, inference, trait, and constant-evaluation results
  with keys that capture their full dependencies. Use targeted worklists
  for fixed-point analyses. Eliminate repeated whole-crate scans and
  quadratic work over unrelated items.
- Keep each supported mode's production path focused on the work that
  mode needs. Share phase implementations across modes. Defer formatting
  and diagnostic rendering until requested. Lower directly from typed
  facts to the published LowIR handoff and minimize redundant file I/O
  and process startup around the pinned backend.

## Performance evidence and acceptance

- Measure changes that affect hot paths, dominant storage, or scaling on
  representative inputs for the capabilities implemented so far. Compare
  equivalent compiler modes with the same inputs, toolchain, and settings.
  Use phase timings, work counts, peak memory, or profiles as appropriate to
  identify the mechanism and verify the improvement. Include growing inputs
  when the change affects algorithmic complexity.
- Use shipped workloads as they become available, including the library
  builds, crate consumers, and self-hosting ladder. Separate front-end work
  and LowIR emission from pinned backend time when investigating compiler
  cost. Reuse still-valid measurements. Record the workload, command, result,
  and relevant tradeoff in the stage notes.
- Address demonstrated repeat work, excessive allocation, and measurable
  regressions in the affected compiler paths. Preserve correctness,
  deterministic output, and the course's canonical checks throughout.
- Preserve interfaces across separately built crates. Validate the pinned
  library and backend inputs before relying on their results. Follow the
  handouts for original libraries, scripts, upstream consumers, macros,
  unwinding, editions, target features and async. Record CPU-dependent
  execution coverage. Verify PA43's hosted async tests and text suite.
- Follow the order in the pinned export. In the reordered course PA35 builds
  std, PA36 compiles scripts, PA37 checks upstream consumers and PA38 builds
  macro hosts. PA45 is Cargo. PA46 runs frontend acceptance and self-hosting.
  The optional short bootstrap cannot establish final acceptance.
- Check each required self-hosting gate in `verification.stages` using
  `python3 scripts/verify_assignment.py paN --mode full --artifact lowir`.
  Use CPPGM `-O3` for both generations. Verify the declared stage 1 ladder,
  byte-identical native objects and linked executables and both negative
  controls. Older exports grade the short ladder in PA37 and the complete
  ladder in PA45. Include the Cargo grade when the export declares it.
- Maintain a compact `notes/paN.md` with the stage base and last reviewed
  commits, capability groups and owners, decisions, remaining work, and
  reproducible validation evidence. Keep build outputs and large diagnostics
  under ignored `obj/` or the run's private artifact directory.

## Ralph handoff

Perform the active phase's required checks on the final tree. Implement
cohesive capability groups, commit intended changes, and leave a clean
worktree. An incomplete implementation handoff must preserve prior stages,
demonstrate current-stage progress, and identify the concrete continuation
obstacle. An audit traces scope and cross-component interactions and fixes
known defects before handoff. From PA38 onward, implementation and
checkpoint turns run earlier text suites and current ordinary checks. Also
test any earlier capabilities affected by the change. Ralph runs exhaustive
verification after the audit, including deferred consumer, host-tool,
runtime and self-hosting checks. Only that verification advances the stage.

When repairing an earlier PA after an export update, use the new fixtures
and references as the baseline and preserve later implementation work. Ralph
returns to the saved verification target once the repaired PA is audited.
