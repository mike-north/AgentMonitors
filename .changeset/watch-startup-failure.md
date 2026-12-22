---
'@agentmonitors/core': patch
---

Stop the watchers that `watchMonitors()` already started when it rejects part-way, for example on an unknown source. A later call can then watch the same monitors.
