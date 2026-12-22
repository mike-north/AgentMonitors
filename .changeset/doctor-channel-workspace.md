---
'@agentmonitors/cli': minor
---

`agentmonitors doctor` adds a `channel-workspace` check for a channel server bound to a workspace with no enabled project or no monitors, such as one from a session launched from `$HOME`. It fails for a channel of the workspace you are diagnosing and warns for any other. Healthy channels are unaffected.
