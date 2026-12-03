## 2026-11-28 — Codex adapter and app-server transport target (001 §3.8, 002 §11.5, 006 §11) — Refs #683

Specified the Codex matrix and launcher-bound app-server delivery with hook fallback (006 §11),
and a default-off per-monitor wake permission (001 §3.8, 002 §11.5). The adapter and transport
remain target; #682 established remote hook-to-thread identity and observed a desktop chat absent
from the default control socket using its own bundled app-server (artifact
[`defaultSocket.desktop`](../../../experiments/host-probe/results/codex-cli-0.172.0.json)). The one
adapter branches on richer transport; acceptance awaits #689. Updated roadmap G19; current
implementation remains Claude-only. The launcher-bound policy was superseded by the daemon-verified
push entry above.

