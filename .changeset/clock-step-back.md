---
'@agentmonitors/core': minor
'@agentmonitors/cli': patch
---

Keep monitors running when the system clock steps back. Polls, held events, throttle windows, retries and high-urgency deliveries no longer wait for the clock to catch up. The newest state is still delivered last, even when it was observed at an earlier clock time.

`RuntimeStore.insertEvent` accepts an optional `receivedAt` time for this.
