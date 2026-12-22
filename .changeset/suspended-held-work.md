---
'@agentmonitors/core': patch
---

A session that is used or resumed while a daemon tick is retiring it, for inactivity or for an expired suspension, now keeps its ephemeral monitors and their held notify work. The suspension and expiry rules for held work are inert until a Claude Code host surface is verified (#831); no released build suspends a session today.
