---
'@agentmonitors/cli': minor
---

When the daemon dies mid-session, the next `hook deliver` restarts it and delivers, or tells the agent exactly why it cannot (pending, backoff, refused, failed or uncertain), instead of returning silently. Automatic restart covers workspaces on their derived default socket and database; a custom endpoint gets the exact command to run. `session start` and the delivery hooks share one start-or-join path with a spawn lock, a record of the last ten start attempts beside the socket (`<socket>.starts.json`) and a backoff from 5 s doubling to 10 min. Hooks write nothing to a daemon from another protocol version and report it instead. Every host hook command, including `session start`, now always exits 0 and reports failures on stderr. Startup locks identify their owner by PID and process start time. `session open` and `session end` send host times so the daemon never reopens an explicitly ended session.
