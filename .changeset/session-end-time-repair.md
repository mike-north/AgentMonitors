---
'@agentmonitors/core': patch
---

Sessions closed before upgrading now report the time they ended instead of a date in January 1970, and an older registration no longer reopens them. Schema migration 9 repairs databases that already stored the wrong value.
