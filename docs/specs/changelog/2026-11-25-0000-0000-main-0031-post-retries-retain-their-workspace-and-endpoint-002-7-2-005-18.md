## 2026-11-25 — Post retries retain their workspace and endpoint (002 §7.2, 005 §18)

A post retry uses the original recipient workspace and daemon endpoint. The workspace's recovery
record remains usable after the recipient changes workspace. A new write requires a matching
registration, and an unconfirmed command prints its recovery parameters.

