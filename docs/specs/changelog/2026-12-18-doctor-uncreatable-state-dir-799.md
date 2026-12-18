## 2026-12-18 — Doctor diagnoses an uncreatable state directory (005 §15, Fixes #799)

Without a reachable daemon, `doctor` reads the selected database only if it exists; otherwise it
reports from an empty in-memory store, so it no longer creates the database or its directory, in
line with "doctor diagnoses only — it never mutates state". A new `state-directory-unusable` finding
names the path component (for example a dangling `~/.local` symlink) that would stop any command from
creating the database directory, and fails a check of the same name, replacing the raw
`ENOENT: mkdir` error.
