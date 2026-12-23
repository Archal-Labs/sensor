---

description: Load organization and repository conventions from Sensor learnings before editing code
argument-hint: "[owner/repo]"
---

Follow the `sensor-learnings` skill to read active team rules before writing or refactoring code.

1. Identify the target repository (`$ARGUMENTS` or the current `origin` remote as `owner/name`).
2. Call Sensor MCP `list_learnings` (scoped to the repository when known), then call `get_learning` for rules relevant to the paths you plan to touch.
3. Also check base-branch rules files (such as `.sensor/rules.md`) if present in the repository.
4. Summarize the active constraints and exception clauses, and apply them while making your code changes.
