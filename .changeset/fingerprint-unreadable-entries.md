---
'@agentmonitors/source-file-fingerprint': patch
'@agentmonitors/cli': patch
---

A dangling or looping symlink, a socket, a FIFO or a non-UTF-8 filename matched by a `file-fingerprint` glob no longer stops the monitor. A tracked path that can no longer be read as a file is reported as `deleted`. Permission errors still fail the observation.
