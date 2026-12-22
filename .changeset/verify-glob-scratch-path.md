---
'@agentmonitors/cli': patch
'@agentmonitors/core': patch
---

`verify` now writes a scratch file that matches the monitor's globs (for example `agentmonitors-verify-<token>.config.ts` for `*.config.ts`), says where it will write before it starts, and fails at once when no matching path can be derived. After upgrading, restart a running workspace daemon.
