## 2026-11-28 — Daemon-verified Codex push (002 §11.5, 006 §11, roadmap G19) — Refs #683

Push targets lead sessions whose hook identity and workspace are verified against a loaded thread
on the shared control socket, with revalidation on reconnect and hook fallback otherwise. Init and
doctor carry folder-trust guidance; doctor reports session reachability, detectable causes and
remedies. Desktop hook delivery remains a target requiring verification. The transport remains
target; current implementation remains Claude-only.

