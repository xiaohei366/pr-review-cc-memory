# Candidate review notes

Source: Codex session 98becffb6c1c7eb0 (2026-11-20).

## Startup and proposal handling

- Check: Verify that startup resolves a supported model alias and retries a transient connection failure. Exercise proposal validation with valid and invalid inputs.
- Exception: Unknown aliases, persistent connection failures, and invalid proposals can legitimately produce errors.
- Evidence: The session reported fixes in all three areas. The expected behavior for these cases is inferred from the reported fixes.

## SDK integrity during validation

- Check: Confirm which SDK copy the validation run loads and whether that copy passes the integrity check.
- Exception: An integrity failure confined to a locally patched copy is an environment-specific finding.
- Evidence: The session reported that a local patch triggered the integrity check and that the pinned copy used for validation passed it. The boundary is inferred from those two observations.
