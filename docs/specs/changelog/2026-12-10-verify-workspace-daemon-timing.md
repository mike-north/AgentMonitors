## 2026-12-10 — Budget verification from the attached daemon (002 §10.5, 005 §16) — Refs #764

Workspace verification queries the serving daemon for its effective monitor interval and configured wake interval. It allows for both when budgeting acquisition and still honors the explicit detection cap. The default observe window keeps the earlier budget based on authored cadence and the five-minute default as its minimum. Daemons without timing metadata use that earlier budget.
