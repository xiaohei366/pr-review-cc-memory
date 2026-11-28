# Candidate review notes

Source: Codex session 2802cdd2158b5dfa (2026-11-11).

## Static mode in diagnostic CLIs

- Check: Verify that static mode validates configuration, component bindings, and declared local paths. Confirm that it skips runtime probes and marks them as unchecked in structured output.
- Exception: Flag a missing local path only when the applicable configuration declares it and requires it to exist.
- Evidence: After the user asked for a faster diagnostic mode, the assistant reported that static mode still flagged missing declared paths and marked skipped component diagnostics as unchecked in JSON.

## Diagnostic callbacks that return a batch of results

- Check: When a callback switches to batch returns, verify that probes retain their deadlines, receive cancellation signals, and finish cleanup after cancellation. Check that an expected probe failure produces a result and allows later independent probes to run.
- Exception: An SDK can enforce its own probe deadline. An unexpected callback exception can be reported as a single callback-level failure.
- Evidence: The user noted that a thrown exception could discard earlier results and proposed returning expected failures as records while preserving probe execution in a separate runner. The assistant reported that evaluator setup used the runner and SDK probes retained their original time limits and cancellation behavior.
