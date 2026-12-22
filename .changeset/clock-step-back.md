---
'@agentmonitors/core': patch
'@agentmonitors/cli': patch
---

Keep monitors running when the system clock steps back. Polls, held events, throttle windows, retries and high-urgency deliveries no longer wait for the clock to catch up.
