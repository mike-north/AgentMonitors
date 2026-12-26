## 2026-12-22 — Held events are stored before newer immediate ones (002 §4.1, §4.3) — Refs #883

With `notify` omitted and a band that reaches `high`, a held high observation was stored after a
newer observation that emitted immediately, so the older state became the latest snapshot and could
be delivered as current. An immediate observation now flushes the monitor's whole held batch first,
within one poll, across polls and after a restart. The claim settle window (§9.1) is unchanged.
