## 2026-11-30 — Method-specific daemon IPC types (002 §10.4, 005 §6) — Refs #708

A shared method table now supplies parameter validation and reply decoding. The
CLI client restores runtime timestamps as `Date` objects from the existing JSON
wire values, including session and event list records. Retry and doctor decoding
preserve optional fields and legacy report handling. A union-valued method
travels with its corresponding parameters. Hook reservations from 0.13.1
remain usable with their ID and claim. Live history text keeps ISO UTC
timestamps. Reply decoding preserves the wire order of retained keys. CLI
presentation keeps its existing diagnostic field order.

