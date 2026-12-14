---
name: skyview
description: skyview repo-specific imp traps and rules
metadata:
  type: project
---

- 4 runs ended with no commits: stage allowed files and commit with three `-m` lines (scope, `Fixes #<issue>`, Co-Authored-By) immediately after RUNTEST passes (rule 5).
- 3 runs failed tests at gate: run the runtest command before committing and read its output to the end (rule 4/10).
- Lint failed 2 times: the runtest command runs lint too; clear every lint error before committing.
- 3 runs over size cap: change only what "The fix" names; write only the test scenarios it lists.
- Edit missed `old_string` 7 times: re-Read the file and copy `old_string` exactly before editing (rule 2).
- Files outside brief (`scripts/conversion-tracking.js`, `scripts/ab-testing.js`) were edited; runner throws those away — leave them alone.
