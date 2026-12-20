---
name: ats-fill-lessons
description: Repo-specific traps and rules for ats-fill imps
metadata:
  type: project
---
- **Worktree not recognized as git repo** – `git ls-files` fails because the imp’s worktree path isn’t a proper Git repository; ensure the worktree has a valid `.git` directory or use the correct git common dir as the runner expects.  
- **Uncommitted changes are lost** – always `git add` and `git commit` after RUNTEST passes; otherwise edits disappear.  
- **Tests must run via RUNTEST** – do not run `npm test` or other commands; RUNTEST runs the brief’s exact test and lint steps.  
- **Edit only allowed files** – the gate permits changes only to files listed in `allow:` (currently `imps/memory/ats-fill.md`); editing other files (e.g., `imps/lib.mjs`) fails the gate.  
- **Kit source file size must stay within baseline** – the test fails if any kit source file grows beyond its baselined size; avoid adding large files or changing existing ones without baselining.