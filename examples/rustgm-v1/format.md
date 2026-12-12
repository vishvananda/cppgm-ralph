Prepare the RustGM compiler for requalification through `{{testStage}}`.

{{briefState}}

This is a release upgrade. Read `spec.md` and the file audit log. Use the
same adapter path as the audit below with the `fmt` subcommand to format
all compiler sources. Review the diff and commit the mechanical formatting
separately. Rerun the file audit, then split oversized functions and files
along existing semantic boundaries. Preserve behavior, ownership, diagnostics,
performance and later assignment work. Keep the existing size limits and
avoid formatting exemptions. Check the build and focused regressions as
you go. Leave the worktree clean. Ralph will run full verification next
and schedule earlier assignment failures separately.

{{modelValidation}}
