## 2026-12-21 — Tie channel binding decisions to the resolved heartbeat write (006 §12) — Refs #776

The idle reaper reused an alias-resolution mismatch for every reread of a heartbeat with the same
workspace and socket spellings. If an alias was restored and the channel refreshed while another
lookup in the same batch was still pending, the fresh matching heartbeat stayed rejected and the
daemon could stop. A decision now applies only to the registry write it resolved; a record written
during the wait is unresolved and protects its session while fresh. Only a positive mismatch on
the resolved write excludes a binding. Validated by the `daemon.test.ts` regression "keeps a
channel whose alias is restored and refreshed while another lookup is pending (issue #776)".
