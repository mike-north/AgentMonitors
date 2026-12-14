---
'@agentmonitors/cli': patch
'@agentmonitors/core': patch
---

Recover workspace delivery using the original socket and database. Serialize startup before
opening SQLite, protect replacement sockets during shutdown, and back off quickly after failed
starts. Deduplicate outage notices across hooks and confirmed channels. Foreground delivery can
resume sessions that became dormant by inactivity.
