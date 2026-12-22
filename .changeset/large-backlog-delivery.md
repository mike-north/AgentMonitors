---
'@agentmonitors/core': patch
---

A session with more than about 32,000 pending events can claim and acknowledge them again instead of failing with `too many SQL variables`. Schema migration 10 adds an index so delivering a large backlog stays fast; older releases refuse the migrated database.
