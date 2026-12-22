---
'@agentmonitors/source-incoming-changes': minor
'@agentmonitors/cli': patch
---

`incoming-changes` events are now titled `Git ref change: <path>` (they fire on your own commits,
resets and checkouts too), and their summaries and payloads list the commits that touched the file.
The unresolvable-ref error names the configured ref and repository path. `init --type
incoming-changes` no longer hard-codes `branch: main` and uses a placeholder path to replace.
