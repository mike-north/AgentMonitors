## 2026-12-10 — Budget verification from the attached daemon (002 §10.5, 005 §16) — Refs #764

Workspace verification queries the serving daemon for its effective monitor interval and configured wake interval. Each phase uses the larger of its daemon-derived budget and the earlier budget based on authored cadence and the five-minute default. Daemons without timing metadata use the earlier budget. Explicit timeouts still apply.
