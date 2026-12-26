---
'@agentmonitors/cli': patch
'@agentmonitors/core': patch
---

A slow or hanging monitor no longer delays the others. A tick now evaluates up to eight monitors at the same time, and `daemon run` starts its next check without waiting for a source that has not answered. Cron monitors keep their minute, and rollup windows and debounce deadlines are met, even while the monitor's own source is slow. A source is never called again while its previous call is still open.

A refresh can no longer bring back the hook-state directory of an ended session that `verify` just removed.
