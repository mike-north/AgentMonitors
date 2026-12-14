## 2026-12-14 — Surface packing failure output (issue #796, 004 §2.7)

The shared packing helper now emits both captured streams before reporting a failed command, and identifies the JavaScript entrypoint in that command. Its tests cover stdout-only and combined output failures.
