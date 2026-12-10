---
'@agentmonitors/cli': patch
---

Show installation, data root, database and version provenance in doctor. Flag mismatched daemon, hook or channel installations, a different serving database, and temporary data paths. Fail the check for a mismatched hook or channel even when delivery is idle or another route can deliver. Accept symlinks and launchers that forward to the intended installation without changing its environment.
