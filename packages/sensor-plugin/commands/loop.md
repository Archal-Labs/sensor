---

description: Run an iterative Sensor fix-and-re-review loop until clean or blocked (up to 5 rounds)
argument-hint: "[--fail-on low|medium|high|critical] [--prompt <focus>]"
---

Follow the `sensor-loop` skill to iteratively review, patch, test, and re-review local changes.

1. Run `sensor review --json --fail-on medium` (incorporating any explicit threshold or prompt from `$ARGUMENTS`).
2. Repeat for up to 5 rounds:
   - If zero blocking findings remain, stop and report clean.
   - Verify reported findings, apply minimal targeted fixes, and run the repository's tests, linter, and typecheck.
   - Re-run `sensor review --json --fail-on medium`.
3. Stop early if the same finding persists across two consecutive rounds or requires a human design decision, and summarize remaining items clearly.
