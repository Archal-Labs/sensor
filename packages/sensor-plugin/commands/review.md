---

description: Run a local Sensor AI code review before pushing and fix verified bugs
argument-hint: "[--staged | --commit <ref> | --base <ref> | --prompt <focus>]"
---

Follow the `sensor-review` skill to review local changes with `@sensor-dev/cli`.

1. Inspect `$ARGUMENTS` (if provided) and pick the right `sensor review` flags (`--staged`, `--commit <ref>`, `--committed --base <ref>`, or `--prompt "<focus>"`). Always include `--json`.
2. Verify each reported finding against the real source files before editing anything.
3. Explain verified findings concisely, apply minimal targeted fixes, and run the project's tests or typecheck.
4. Report what was fixed and any findings that were verified false positives or require a human decision.
