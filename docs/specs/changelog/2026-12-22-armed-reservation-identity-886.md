## 2026-12-22 — An armed poll names its process, not only its PID (002 §2.2, 008 §5.3) — Refs #886

A daemon killed while it armed a poll left a reservation that counted as live whenever its PID was in
use again, including by the restarted daemon, so that monitor never ran again. The reservation now
records the process start identity. A reservation under the checker's own PID that it did not make is
dead. One without an identity (an older version, or a platform without evidence) under another live PID
is trusted for ten minutes.
