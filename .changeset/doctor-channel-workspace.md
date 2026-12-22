---
'@agentmonitors/cli': minor
---

`agentmonitors doctor` adds a `channel-workspace` check for a channel server bound to a workspace with no enabled project or no monitors, such as one from a session launched from `$HOME`. It fails when the workspace you are diagnosing is not enabled, or when one of its sessions has a channel bound elsewhere. It warns, without failing, for an enabled workspace with no monitors yet and for other projects' channels. Healthy channels are unaffected.
