---
'@agentmonitors/cli': patch
---

The daemon monitors again on slow or CPU-limited hosts, where every scan failed with `Filesystem
scan lookup timed out`. Starting a helper process no longer counts against the lookup time limit.
