---
'@agentmonitors/cli': patch
---

Bundle the patched `cross-spawn` (7.1.2) used by the MCP SDK's stdio transport, clearing GHSA-ghv9-86vm-4v8m (command injection on Windows when spawning batch files).
