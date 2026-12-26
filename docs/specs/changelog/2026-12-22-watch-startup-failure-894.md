## 2026-12-22 — A failed `watchMonitors()` stops the watchers it started (002 §2.3) — Refs #894

When a later monitor made `watchMonitors()` reject, watchers it had already started kept running with
no handle to stop them, and held their monitors' slots against a second call. The call now aborts and
awaits them before it rejects. Watchers from an earlier successful call are untouched.
