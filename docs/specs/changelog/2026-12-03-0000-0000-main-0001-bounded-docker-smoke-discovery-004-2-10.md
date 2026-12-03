## 2026-12-03 — Bounded Docker smoke discovery (004 §2.10)

The Docker install smoke records a skip when its reachability probe fails or exceeds
its five-second deadline, which terminates the client with SIGKILL. The serial CI job
includes the uncached smoke.
