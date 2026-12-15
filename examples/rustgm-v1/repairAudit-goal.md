Complete the repair review of RustGM `{{testStage}}` for {{runName}}.
Review the changes since {{repairBase}} against the repaired contract
and directly affected consumers. Use focused tests. Fix remaining failures
of that contract and any demonstrated regression caused by the repair in
behavior or required output. Preserve exact IDs and ordering where required
by the handout, graded mode or a consumer.

Recording incidental numbering differences outside those requirements and
unrelated pre-existing issues is sufficient, even if a probe previously
matched the reference. Skip exhaustive reference comparisons and a fresh
whole-stage audit. Ralph alone runs the full ladder through `{{repairFor}}`
after handoff. Its result is outside this goal.

Preserve fixtures. Only if the repair changed a reference sidecar, verify
that correction under `spec.md`. Unchanged references need no justification.

Record the reviewed commits and validation evidence in the stage notes.
Commit intended changes, pass the configured checks and leave a clean tree.

{{modelValidation}}
