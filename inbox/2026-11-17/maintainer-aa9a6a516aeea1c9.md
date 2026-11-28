# Candidate review notes

Source: Codex session aa9a6a516aeea1c9 (2026-11-17).

## References in documents distributed outside the repository

- Check: Open the document in its intended upload or export format and verify that readers can reach the referenced figures, guides, and supporting reports.
- Exception: Relative links are appropriate when the distributed package includes the referenced files and preserves their directory layout.
- Evidence: The user said relative links would be ineffective after uploading the Word report. They requested an embedded appendix for that report and source repository links for the separately uploaded design document.

## Experiment recovery after a component failure

- Check: Inspect the failure and resume paths for evidence that the original failure status and diagnostics remain queryable after recovery and that resuming preserves the experiment identity.
- Exception: An explicit restart or fork may create a new experiment ID if the original failure record remains available and any promised lineage is retained.
- Evidence: The user requested visible failure details and a recovery demonstration. The assistant reported that a demo resumed under the same experiment ID and retained the initial failure receipt.
