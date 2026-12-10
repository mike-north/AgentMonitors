---
'@agentmonitors/cli': patch
'@agentmonitors/core': patch
---

Run channel delivery through a shared driver that sizes each reservation and commits only after host confirmation.
Allow strict-cap transports to reserve selected events. Report an uncertain channel commit result.
Apply direct-post eligibility before choosing a delivery and measure standalone reminders before taking a strict-cap lease.
