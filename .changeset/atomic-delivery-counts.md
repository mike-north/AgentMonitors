---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

Commit delivery bookkeeping atomically, including the deadline clear for a presented truncated post.
Count net-suppressed projections separately in doctor and monitor explain for sessions whose current role is lead.
Doctor marks delivery counts unavailable when an older daemon omits the suppressed count.
