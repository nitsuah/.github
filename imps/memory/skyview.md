---
name: skyview
description: skyview repo-specific imp traps and rules
metadata:
  type: project
---
 
- Playwright visual tests need @playwright/test image; node:22 lacks browsers (skyview#253). Use correct Docker image.
- Auth tests require exact SQL string emission; change code to emit expected statement, not test (skyview#234).
- Commit with three `-m` lines (scope, `Fixes #<issue>`, Co-Authored-By) immediately after RUNTEST passes; uncommitted work is lost (rule 5).
- RUNTEST fails with 'git ls-files failed in /app: fatal: not a git repository' when Docker container lacks git worktree at /app (skyview#331).
- Edit must re‑read the file and copy `old_string` exactly; missed 7 times (rule 2).