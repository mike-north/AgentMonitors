---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

A source signal with no snapshot, such as `command-poll`'s "Command failing", is no longer rendered by `shape.render: rendered` or evaluated by a `payload` transform. It can no longer hide an earlier output change or be dropped by a CEL gate.
