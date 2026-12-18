---
'@agentmonitors/cli': patch
---

`doctor` no longer fails with a raw `ENOENT: mkdir` when the data directory cannot be created. Without a daemon it no longer creates the database at all, and a new `state-directory-unusable` finding names the broken path (such as a dangling `~/.local` symlink) with a remediation.
