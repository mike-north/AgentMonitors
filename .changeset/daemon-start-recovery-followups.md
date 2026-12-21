---
'@agentmonitors/cli': patch
---

Bound daemon recovery launches that stall before taking the spawn lock, stop recording start contention as a failure, and keep one stored backoff deadline per endpoint.

A launched starter that is merely slow is no longer held off by the backoff its own lateness caused, and the backoff notice now includes the restart command.

The spawn lock and start-attempt record now resolve symlinks in the socket directory. Where the socket sits behind a symlink, an older and a newer CLI running together use different locks and records, so both may spawn; daemon bind admission still prevents a double serve.
