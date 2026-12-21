## 2026-12-21 — The next hook restores delivery after a daemon dies (002 §6.1, §10.2, §10.4, §10.8; 005 §10; 006 §5.2; 008 §4.1.1, §5.3; Closes #536)

A daemon that dies mid-session no longer stalls delivery silently. SessionStart and the delivery
hooks share one start-or-join path, keyed on the resolved socket, with §10.8's start-attempt rules
made current per endpoint: a spawn lock, a record of the 10 latest attempts, and a backoff from 5 s
doubling to 10 min. A delivery hook restarts a workspace on its derived default socket and database
and delivers in the same hook, or tells the agent why it cannot: pending, backoff, refused (custom
endpoint, with the exact restart command, or a daemon on another protocol), failed or uncertain.
With a reachable daemon a hook does no recovery work. The channel reports a lost daemon on stderr
and no longer claims that hook-state still delivers.

The daemon now judges registration against explicit end by host timestamps in one transaction
(migration 5): only a later registration reopens an ended session, an open without a registration
time never does, and a stale end is ignored. Delivery activity returns a dormant session to active,
never an ended one. `ping` reports a protocol version and hooks make no lifecycle or delivery write
across versions. Every host hook exits zero, enforced once at the CLI entry. Lock and launch owners
are identified by PID and process start identity.

Review follow-ups: the migration backfills `closed_at` from `dormant_at`, so a session that ended
before the upgrade stays ended against late hook activity. An outage notice reaches the agent once
per outage and session, tracked in a marker beside the socket and cleared when the daemon answers,
and a socket that accepts is pinged once more before the result is uncertain. A SessionEnd during an
incompatible-daemon window is dropped; this is a documented known limit.
