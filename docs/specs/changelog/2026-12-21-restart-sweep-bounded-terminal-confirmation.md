## 2026-12-21 — Confirm restart-sweep reaps within a bounded re-read (008 §4.2) — Refs #791

The restart sweep read each SIGKILLed target's state once, immediately after kill(2). That call
only queues the signal, so on a loaded host the target could still read as running and the sweep
recorded `failed` ("termination could not be confirmed (running)") for a process that died moments
later. The sweep now re-reads only targets that still read as running, sending no further signal,
within one confirmation budget per sweep: a single 2-second deadline shared by every signal batch,
PID and discovery pass, so stuck targets cannot add 2 seconds each and push the sweep past
SessionStart's 8-second boot wait. After the deadline, later targets get a single read. `reaped`
still requires terminal evidence, and termination that is unconfirmed is still `failed`.

Validated by journal unit cases (running, running, then terminated is `reaped` with one SIGKILL, on
both the single-PID and the batched signal path; stuck targets across many single-PID or batched
confirmations finish within the one budget) and by the restart-sweep reconciliation cases under CPU
load.
