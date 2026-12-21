## 2026-12-14 — Recheck parked pull watchers for reverted edits (002 §2.2) — Refs #775

After refusing a pull because of an unpublished definition edit, the watcher waits for publication, cancellation, or an elapsed-time recheck. The delay starts at 250 ms, doubles to a 30-second cap, and resets when a pull resumes. Tests cover reverting an established watcher's cadence or an initial definition without a tick, plus bounded rereads and database writes while a rollup edit awaits publication.
