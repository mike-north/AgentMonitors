## 2026-12-14 — Verify workspace daemon identity during delivery recovery (002 §10.2, 005 §9.2/§12.2/§13, 006 §5.2.1, 008 §4.4) — Refs #536

The serving daemon records its original database and socket. Recovery verifies that binding and
the open session before entering the same startup admission used by SessionStart. Admission
covers journal reconciliation, database open and shutdown. Socket cleanup checks the published
inode. Failed starts return promptly and share a retry delay.

Outage advisories are deduplicated by generation across hooks and confirmed channels. Hooks can
surface an advisory when the channel has no confirmed route.
