## 2026-12-22 — `incoming-changes`: what emits, event wording, commits and diagnostics (003 §6, 005 §2, 004 §2.4) — Closes #855

Emission is unchanged: any movement of the tracked ref that changes `paths` fires, including your
own commit, a reset backwards and, when tracking `HEAD`, a checkout. The spec now says so, and event
titles read `Git ref change:` instead of `Incoming change:` because the source cannot tell who made
a change. Summaries and payloads now carry the commit range with up to three subjects and authors.
The unresolvable-ref error names the configured ref and repository path, replacing the static
message chosen for #305; authored values are quoted, escaped and bounded, and Git stderr is still
never forwarded. The scaffold omits `branch` and uses a placeholder path.
The summary labels that range `latest step`, because catch-up (`net`) delivery keeps the newest
event's summary while its diff can span earlier steps. Commit authors and subjects are documented
as unverified repository text.
