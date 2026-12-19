---
name: skyview
description: skyview repo-specific imp traps and rules
metadata:
  type: project
---

- Browser tests (`tests/visual-docs`, `tests/journeys`) need the Playwright image matching `@playwright/test`; plain `node:22` has no browsers (skyview#253). Visual/CSS changes are session work, not imp work.
- Auth tests mock exact SQL strings: change the code to emit the expected statement, not the test (skyview#234).
- Commit with three `-m` lines (scope, `Fixes #<issue>`, Co-Authored-By) right after RUNTEST passes (rule 5); 4 runs lost uncommitted work.
- Run RUNTEST before committing and read to the end; it runs lint too (3 gate test fails, 2 lint fails).
- Change only what "The fix" names and write only the test scenarios it lists; 3 runs went over the size cap.
- Edit missed `old_string` 7 times: re-Read and copy it exactly (rule 2).
- Never edit `scripts/conversion-tracking.js` or `scripts/ab-testing.js` unless the brief allows; out-of-scope edits are thrown away.
