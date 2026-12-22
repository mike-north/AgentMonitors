---
'@agentmonitors/core': minor
'@agentmonitors/cli': patch
---

Remove exports that nothing in Agent Monitors uses: `createImmediateNotifier`, `createDebounceNotifier`, `createThrottleNotifier`, `Notifier`, `NotifyCallback`, `fingerprintText`, `SessionEventFilter`, `schedulingDefaults.fileFingerprintPollMs` and `schedulingDefaults.apiPollMs`.

The runtime applies `notify` timing itself and stores held work, so the in-memory notifiers have no replacement. To query events, use `EventQuery`. A source's own default gives its poll cadence.

The CLI package description no longer mentions the removed inbox command.
