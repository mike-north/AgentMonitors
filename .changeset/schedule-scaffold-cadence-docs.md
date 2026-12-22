---
'@agentmonitors/cli': patch
'agentmonitors': patch
---

`init --type schedule` now scaffolds `cron` and `timezone` in the top-level `cadence` block, the
documented placement. Existing `watch.cron` monitors still work. Both package READMEs now include a
quick start. The `schedule` scaffold sets `watch.label` so event titles still name the
schedule, and `hook deliver --help` lists the current hold reasons.
