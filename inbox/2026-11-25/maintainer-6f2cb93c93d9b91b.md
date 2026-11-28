# Candidate review notes

Source: Codex session 6f2cb93c93d9b91b (2026-11-25).

## Resource path canonicalization

- Check: Check that resource grouping uses canonical paths, loading and running still accept supported ancestor aliases, and in-place write validation inspects the configured path so canonicalization cannot hide a link.
- Exception: Rejecting linked write targets or paths that escape a declared resource boundary can be intentional. Flag load-time rejection when it affects an otherwise supported ancestor alias.
- Evidence: The review identified an ancestor-link check shared by loading and write-back. The follow-up reported that a directory junction blocked diagnostics before the change and that loading and running later worked while in-place writes remained blocked.

## Initial snapshot rollback and export

- Check: After a later revision changes local files, check that preview and rollback compare the initial snapshot with current destination contents. Verify that exporting the initial snapshot to an empty directory includes the full baseline.
- Exception: Generated revisions may omit roots they did not change. An initial rollback can report no changes when the destination already matches the baseline, and write protections still apply.
- Evidence: The review traced the empty destination list to a filter that compared the initial snapshot with itself. The follow-up reported an empty preview after files had changed, followed by successful restoration and baseline export after the fix.
