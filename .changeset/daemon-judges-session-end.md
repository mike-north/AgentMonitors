---
'@agentmonitors/core': minor
---

The runtime now orders explicit session registration against explicit session end itself. `OpenSessionInput.registeredAt` and the new `endedAt` argument of `closeSession` carry host times; an ended session (`AgentSessionRecord.endedAt`) reopens only for a registration later than its end, an open without `registeredAt` never reopens it, and an end older than the latest registration is ignored. Delivery activity now returns a dormant session to `active`, but never an ended one. Schema migration 5 adds the two time columns; older releases refuse the migrated database.
