---
'@agentmonitors/cli': patch
'@agentmonitors/core': patch
---

`verify` now fails in a workspace that is not enabled, says which delivery lifecycle a pass proved
(and what an ordinary turn delivers for `normal`/`low` monitors), labels the delivered text as a
sample, and removes the directories it created. The runtime no longer recreates the hook-state file
of a dormant session after it has been removed, recreates any other session's removed directory, and
no longer lets one session's failed refresh leave other sessions stale.
