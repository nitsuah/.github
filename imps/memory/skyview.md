---
name: skyview
description: skyview repo-specific imp traps and rules
metadata:
  type: project
---
- Browser tests need Playwright image `@playwright/test`; `node:22` lacks browsers (skyview#253).
- Auth tests require exact SQL strings; code must emit expected statements (skyview#234).
- Commit with three `-m` lines (scope, `Fixes #<issue>`, Co-Authored-By) right after RUNTEST passes; uncommitted work is lost.
- Run RUNTEST before committing and read output to end; it includes lint (3 test, 2 lint failures).
- Change only what \"The fix\" names and write only listed test scenarios; avoid size cap violations.
