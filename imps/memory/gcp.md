---
name: gcp-repo-lessons
description: Repo-specific traps and rules for gcp repository
metadata:
  type: project
---

- **Uncommitted work lost** — edits made but not committed; run RUNTEST → `git add` → `git commit` with three `-m` flags (Rule 5).
- **Tests fail at gate** — tests not executed before commit; run RUNTEST first and read full output (Rule 4/10).
- **Lint blocks gate** — lint errors cause gate failure; fix all lint issues before committing (Rule 4/10).
- **Edits outside allow** — changes to files not listed in `allow:`; edit only files under `allow:` (Rule 1/7).
- **Command denials / path errors** — using denied commands or incorrect paths; use one Bash command per call and repo‑relative forward‑slash paths, `Glob` before `Read` (Rule 1/7).