## 2026-11-28 — Codex surface reachability evidence (006 §11.3) — Refs #682

Corrected the Codex richer-transport evidence. A plain TUI without command-line configuration
overrides uses the shared managed daemon and appears on the default control socket; the earlier
negative result came from `-c` overrides, which run the TUI embedded. The desktop app's bundled
app-server uses stdio with no external endpoint (artifact
[`surfaces`](../../../experiments/host-probe/results/codex-cli-0.172.0.json)). The push policy in
006 §11.8 was unchanged at that point; the launcher-bound policy was superseded by the
daemon-verified push entry above.

