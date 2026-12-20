---
name: ats-fill-lessons
description: Repo-specific traps and rules for ats-fill imps
metadata:
  type: project
---

- **Edits left uncommitted** (×3): imps edit files but never `git add` + `git commit`; Rule 5 requires committing after RUNTEST passes or work is lost.
- **Tests never run** (×3): imps skip the RUNTEST command from gate limits; Rule 4/10 mandates RUNTEST must pass before committing.
- **Turn cap exceeded** (×2): imps spend >20 tool calls analyzing without writing; open the file named in "The fix" and edit within first few turns.
- **Wrong test command** (×1): imps run `npm test` or `vitest` instead of the RUNTEST command defined in gate limits; only RUNTEST is allowed.
- **Outside‑allowlist edits** (×4): imps modify files outside `allow:` (e.g., `config/eslint.config.mjs`), causing gate rejection; only change files listed in allow list.
