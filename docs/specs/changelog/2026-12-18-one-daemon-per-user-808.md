## 2026-12-18 — One daemon per user (target) (002 §10.8, roadmap G23, Refs #808)

Adds a target section for consolidating to one per-user daemon that hosts many workspaces, so daemons
no longer pile up per repository and worktree. Hooks start it only when none answers, behind a
per-user startup lock and a backoff read from a record of the 10 most recent start attempts, which
`doctor` shows. Idle handling moves from the process to each workspace, so a headless session's
workspace keeps ticking.

Decided (Mike, 2026-12-18): the per-user daemon never exits for being idle, and a newer CLI asks the
running daemon to drain and restart on the newer version, while an older CLI never replaces a newer
daemon.
