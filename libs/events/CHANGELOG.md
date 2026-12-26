# @agentmonitors/events

## 0.1.0

### Minor Changes

- 94484d7: First release. Record events durably in a SQLite database you already have open, and hand each one to a named reaction until it is handled. A step decides or records something in the same transaction. A handoff starts something outside the database, at least once, with a stable delivery id. `pace` is a ready-made step that debounces, throttles or rolls up events. `runKey`, `defer` and `pending` let a caller run, hold back and inspect one key.

## 0.0.0

- Initial release.
