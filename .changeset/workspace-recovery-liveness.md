---
'@agentmonitors/cli': patch
---

Use the workspace's default endpoint for manual restarts despite shell overrides. Retry expired
launches when the socket lock is free and report an outage promptly when it is held. Recognize
normalized workspace spellings during channel session lookup.
