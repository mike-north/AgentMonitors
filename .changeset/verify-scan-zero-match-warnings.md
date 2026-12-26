---
'@agentmonitors/cli': patch
---

`verify` now prints a `Warning:` before its verdict (and lists it in the JSON `warnings` array) when a monitor's globs match no existing files, so a PASS that rests only on the file `verify` created is not mistaken for a working glob. `scan` now reports the same per-monitor warnings as `validate`, in every format.
