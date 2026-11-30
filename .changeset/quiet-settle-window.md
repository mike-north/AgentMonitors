---
'@agentmonitors/core': patch
---

High-urgency interrupts no longer become eligible before their full settle window has elapsed since the recorded observation time; they may become eligible up to a second later than before.
