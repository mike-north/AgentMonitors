## 2026-12-22 — Socket path limit counts bytes; an empty `XDG_DATA_HOME` is unset (002 §10.2–§10.3, 005 §1) — Refs #872

A socket path over 100 bytes now uses the short fallback path, where the check used to count
characters. A daemon that an earlier release bound at a path of 100 characters or fewer but over 100
bytes is not looked for, so it must be stopped before upgrading. An empty `XDG_DATA_HOME` now means `~/.local/share` instead of a data root
relative to the current directory.
