---
name: skyview
description: skyview repo-specific imp traps and rules
metadata:
  type: project
---
- Browser tests need Playwright image matching `@playwright/test`; node:22 lacks browsers (skyview#253).
- Auth tests require exact SQL → change code to emit expected SQL (skyview#234).
- Commit with three `-m` lines after RUNTEST passes (rule 5); 4 runs lost uncommitted work.
- Run RUNTEST before committing and read to end; includes lint (3 test, 2 lint failures).
- Change only specified test scenarios; avoid size cap overages (3 runs).