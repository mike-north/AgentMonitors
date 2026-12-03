---
'@agentmonitors/core': minor
---

Add `codexAdapter`, a built-in host adapter for Codex sessions that maps the lifecycle hooks Codex fires and shares the hook-state path rules with the Claude Code adapter. Sessions can now carry a verified `TransportBinding` (control socket and thread id) that survives restarts and is cleared when the workspace changes or the binding is invalidated. Monitors accept a `wake-on-delivery` frontmatter boolean (default `false`); each materialized event records the value from the monitor revision that produced it. Adapter lifecycle maps may now omit points a host does not provide.
