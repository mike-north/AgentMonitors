---
'@agentmonitors/cli': patch
---

Reject malformed and out-of-range daemon timer, verification timeout, and monitor row-limit options before accessing runtime state. Preserve omitted defaults and `--reap-after-ms 0`, and report exact diagnostics in each command's existing output format.

Validate every occurrence of a repeated flag. Use the last value when all occurrences are valid.
