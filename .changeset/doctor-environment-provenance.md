---
'@agentmonitors/cli': patch
---

Show installation, data root, database and version provenance in doctor. Fail known daemon binary, data root and database mismatches. Fail hook or channel installation and data root mismatches even when delivery is idle or another route can deliver. Record the loaded entry path in heartbeats so retargeting a symlink leaves the running installation identifiable. Accept symlinks and launchers that forward to the intended installation without changing its environment.

Compare the daemon's captured binary and data-root paths directly. Resolve relative data roots in the serving process's working directory.
