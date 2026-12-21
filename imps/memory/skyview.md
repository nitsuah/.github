---
name: skyview
description: skyview repo-specific imp traps and rules
metadata:
  type: project
---
- Uncommitted work lost (4 runs) if not committed with three -m lines (scope, Fixes #<issue>, Co-Authored-By) after RUNTEST passes (rule 5).
- Run RUNTEST before committing (includes lint); test failures occur if lint errors exist (3 test, 2 lint failures).
- Exceed size cap (3 runs) by changing beyond 'The fix' scope and not listing test scenarios.
- Missed old_string 7 times; re-Read and copy exact string per rule 2.