---
'@agentmonitors/source-api-poll': patch
'@agentmonitors/source-command-poll': patch
'@agentmonitors/cli': patch
---

Editing a poll monitor's URL, method, command, `cwd` or collection settings no longer reports a change that did not happen: the first successful call for the new target records a new baseline. State saved by earlier versions is compared as before.
