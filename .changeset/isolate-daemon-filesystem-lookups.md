---
'@agentmonitors/cli': patch
'@agentmonitors/core': patch
---

Isolate daemon monitor discovery, definition revalidation, and channel binding lookups in child processes. Progress keeps healthy discovery running, and stalled children release their live slots without blocking unrelated directories. Fresh channel heartbeats with unresolved bindings remain eligible for protection. The runtime revalidates the definition after arming a source reservation, preserves cadence on refused starts, and retries pull watchers at their next eligible minute.

Filesystem lookup deadlines use elapsed time independently of monitor scheduling. Established pull watchers can continue through notify edits that preserve their source scope and cadence, with each yielded batch still subject to notify admission.
