---
'@agentmonitors/core': minor
'@agentmonitors/cli': patch
---

Listing or acknowledging a session’s events now counts as that session’s activity, so a headless consumer that polls its own session no longer goes dormant and lets the daemon stop. `session open` notes the inactivity bound on stderr. Core exports `DEFAULT_SESSION_DORMANCY_MS`.
