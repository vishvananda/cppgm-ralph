Complete the repair review of RustGM `{{testStage}}` for {{runName}}.
Ralph will resume verification through `{{repairFor}}`. Review the changes
since {{repairBase}} against the repaired contract and directly affected
consumers. Resolve failures of that contract and regressions introduced by
the repair. Verify with focused tests. Preserve fixtures and verify any
reference correction as required by `spec.md`.

Unrelated pre-existing issues are outside this review. Recording them is
sufficient. A new whole-stage audit, exhaustive reference parity and the
full ladder are outside the completion criteria. Ralph runs verification.

Record the reviewed commits and validation evidence in the stage notes.
Commit intended changes, pass the configured checks and leave a clean tree.

{{modelValidation}}
