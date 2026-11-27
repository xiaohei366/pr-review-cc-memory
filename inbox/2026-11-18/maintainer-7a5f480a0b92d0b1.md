# Candidate review notes

Source: Codex session 7a5f480a0b92d0b1 (2026-11-18).

## ARSI-80 trial cleanup

- Check: Check that terminal trials validate and preserve their results before reclaiming trial-owned temporary files, images, and volumes.
- Exception: Required evidence copies and shared BuildKit cache can follow their own retention policies.
- Evidence: The session reported artifacts left after trials ended and a later bulk cleanup. It listed validation before cleanup as an acceptance criterion. Automatic cleanup and its ordering remain unverified.

## ARSI-80 dashboard scores

- Check: Check that baseline and candidate scores use the same independent test set and include timed-out tasks in the denominator.
- Exception: A separately labeled validation subset can have its own score, and an unfinished baseline can be shown as pending.
- Evidence: The session reported 5/10 for the baseline and 2/10 for the candidate, including one candidate timeout, and verified dashboard access. Mixing cohorts or dropping timeouts is a review hypothesis.
