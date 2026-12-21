---
'@agentmonitors/cli': patch
'@agentmonitors/source-file-fingerprint': minor
---

The daemon runs file-fingerprint observations in killable helper processes that fail after 10 seconds without progress, so large trees that keep progressing are not cut off. Admission is keyed by each glob's base directory, so a stall under an absolute path does not block sibling monitors of the same workspace. Helpers also exit when their daemon dies without cleanup. A monitor whose globs reach a hung mount or a FIFO with no writer now records an errored observation and keeps its previous baseline, instead of delaying other workspaces or keeping the daemon from exiting. `@agentmonitors/source-file-fingerprint` exports `observeFileFingerprint()`, the source's observation with a progress callback.
