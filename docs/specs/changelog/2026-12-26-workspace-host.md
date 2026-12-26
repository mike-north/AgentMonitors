## 2026-12-26 — One process can host several workspaces (002 §10.8) — Refs #808

Everything one workspace owns in a daemon is now one unit, and one process can run several
side by side: the first step toward one daemon per user. `daemon run` still hosts exactly one
workspace and behaves as before, except that it closes its database when it stops, after every admitted request has settled (002 §10.2).

002 §10.8 no longer waits for a verified host surface (#831): until one exists, inactivity retirement
(002 §6.2) ends the sessions that keep a workspace attached. The roadmap (G23) records the build
order and the risks found so far.

Validation: `apps/cli/src/workspace-host.integration.test.ts` runs two workspaces in one process and
checks that a stuck observation in one does not delay the other, that a detached workspace resumes
from its own database, and that idleness is reported per workspace.
