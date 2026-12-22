---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

The daemon's restart sweep is now safe when another daemon writes the same command journal at the same time. It no longer kills a daemon that registered after the sweep started, and it no longer loses or orphans recorded command PIDs when two sweeps overlap. A daemon started in the background from inside a monitor command is no longer killed when the daemon that ran the command restarts.
