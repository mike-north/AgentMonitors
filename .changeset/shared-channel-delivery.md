---
'@agentmonitors/cli': patch
'@agentmonitors/core': patch
---

Run channel delivery through a shared driver that sizes each reservation and commits only after host confirmation.
Allow strict-cap transports to reserve selected events. Report an uncertain channel commit result.
Apply direct-post eligibility before choosing a delivery. Measure standalone reminders before leasing them and decline the lease if the claim changes.
Keep idle channel sessions active and preserve delivery with older running daemons. Include the pending-work marker on a reminder when it fits.
