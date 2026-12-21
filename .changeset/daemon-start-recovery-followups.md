---
'@agentmonitors/cli': patch
---

Bound daemon recovery launches that stall before taking the spawn lock, stop recording start contention as a failure, and keep one stored backoff deadline per endpoint.
