Complete the PA33 parity audit against the pinned C++ compiler. Review connected
source groups and close concrete translation gaps exposed by the final gate.

{{briefState}}
Inventory status: {{testStatusSummary}}
Primary log: {{lastTestLogPath}}

Read AGENTS.md, CLONE_CONTRACT.md, spec.md, porting.md and the compact current
ledger. PA33 is the whole-source inventory label, not an assignment feature task.
Use the frozen C++ files directly. Preserve functions, fields, control flow,
persistent state, failure restoration, lazy/short-circuit order, live queues and
cache boundaries. Record Rust-required representation adaptations; defer optional
redesign, abstractions and optimization. Keep the frozen per-file mapping.

After a reference update, recover remaining changed owners and consumers first.
Diff the pinned sources; old plans and receipts do not establish current parity.
Reuse unchanged reviews and renew affected evidence and usable milestones.

Review changed producers and consumers together since the reviewed tip. Trace
branches, state lifetimes and queue/cache boundaries. Close concrete gaps as one
coherent group; queue unrelated work. Stubs receive no correspondence credit. Use make inspect SOURCE=dev/path.cpp for correspondence. Preserve shared
pointer/error conventions, SAFETY invariants and the unsafe ledger. No C++ FFI
or oracle substitution.

Build, lint and audit the group once at handoff; run focused exact comparisons
while translating. Reuse probe infrastructure via python3 scripts/port_check.py
probe RECIPE.json, or record -- COMMAND. Run memory/alias and allocation-failure
probes for changed ownership, lifetime or cleanup behavior and concrete safety
concerns; reuse evidence for unchanged mechanisms. Use focused checks to
diagnose failures, then run the exact `fullParity` command below on the final tree.

Fill current whole-source reviews and function correspondence, then mark only
fully translated/reviewed source rows complete. Keep one ledger: batch, reviewed
tip, mappings/adaptations, findings, evidence and next dependency. Commit the
fixes and leave the worktree clean. Keep the goal active until `fullParity`
exits 0 on the committed tree, then call `update_goal` with status `complete`.
Ralph independently reruns the required gates before advancing. If a host
resource failure prevents validation, report the exact failure and leave the
goal blocked. Preserve the configured checks and Ralph state.

{{modelValidation}}

Final advancement requires the complete inventory, all PA1–PA34, PA37 and PA38 differential/course/debug lanes and full Rust quality. PA35 proves clean C1==C2==CR==C3; partial probes never satisfy it.
