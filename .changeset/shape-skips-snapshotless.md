---
'@agentmonitors/core': minor
'@agentmonitors/source-command-poll': patch
'@agentmonitors/cli': patch
---

`command-poll`'s "Command failing" and "Command recovered" signals are no longer rendered by `shape.render: rendered` or evaluated by a `payload` transform. They can no longer hide an earlier output change or be dropped by a CEL gate.

A source can set the new optional `Observation.health` field (`'failing'` or `'recovered'`) to mark such a signal.
