## 2026-11-28 — Daemon event queries honor workspace scope (002 §10.5)

`events.list` forwards the optional workspace path to the runtime. A scoped query
includes matching workspace and global events. Omitting the path allows matching
events from every workspace.

