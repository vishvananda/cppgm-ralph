Review the repair of RustGM `{{testStage}}` before Ralph resumes verification
through `{{repairFor}}`. This stage passed an earlier audit.

{{briefState}}

The repair base is {{repairBase}}. Compare that commit with HEAD, including
all repair and checkpoint commits. Use the stage notes and pinned handout
to identify the failing cases and the contract they exercise.

Check that the repair handles the underlying behavior beyond the exact
fixtures. Trace the changed compiler paths into directly affected consumers,
including later assignments. Run the affected tests and focused regressions.
Reuse applicable evidence for unchanged code. Fix remaining failures of the
repaired contract and any demonstrated regression caused by the repair in
behavior or required output.

Preserve exact IDs and ordering where required by the handout, graded mode
or a consumer. For example, when an extra inspection mode shows a changed
ID on an execution fixture, check whether the ID is required or affects
behavior. Recording incidental numbering differences outside those
requirements and unrelated pre-existing issues is sufficient, even if a
probe previously matched the reference.

Preserve fixtures. Only if the repair changed a reference sidecar, verify
that correction under `spec.md`. Unchanged references need no justification.

Skip a fresh whole-stage audit and exhaustive reference comparisons.
Ralph alone runs the full ladder through `{{repairFor}}` after handoff.
Its result is outside this goal.

Record the reviewed commits, findings and reproducible validation in the
stage notes. Commit intended changes, run the required checks on the final
tree and verify a clean worktree.

{{modelValidation}}
