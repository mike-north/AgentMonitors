---
'@agentmonitors/cli': minor
'@agentmonitors/core': minor
---

A delivered event now says when it is not the latest for its object. If a file is deleted and recreated before the high-urgency deletion is delivered, the agent sees `File deleted` together with `Not the latest: a newer change to the same object is recorded: File created`. Delivery events carry this as the optional `newerEvent` field. Which events are delivered, and when, does not change.
