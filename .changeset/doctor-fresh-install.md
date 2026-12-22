---
'@agentmonitors/cli': patch
---

`doctor` no longer raises false alarms on a fresh install: the published `agentmonitors` launcher is not reported as a `binary-wrapper` mismatch, and a monitor that has not been observed because no daemon is running (and no agent session is open) is shown as pending instead of failing. Text output now ends with a symbol legend and a one-line verdict.
