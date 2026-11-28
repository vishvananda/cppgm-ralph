Complete the PA33 parity audit against the pinned C++ compiler. Close concrete
translation gaps while preserving frozen structure, algorithms and lifetimes.
Review correspondence, record Rust-required adaptations and update the compact
ledger. Use focused comparisons to diagnose failures, then run the exact
`fullParity` command below on the final committed tree.

Call `update_goal` with status `complete` only after `fullParity` exits 0 and
the worktree is clean. Ralph independently reruns the required gates before
advancing. If a host resource failure prevents validation, report the exact
failure and leave the goal blocked. Preserve the configured checks and Ralph state.

{{modelValidation}}
