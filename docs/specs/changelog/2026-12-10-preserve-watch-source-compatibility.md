## 2026-12-10 — Preserve legacy watcher delivery and source timezone validation (001 §3.1, 002 §2.3, 003 §2, 004 §2) — Refs #764

Legacy push sources continue delivering batches through their own subscriptions. Sources that opt into pull-driven watching use the monitor cadence. Runtime and CLI validation check IANA zone names for any source schema that declares a timezone property.
