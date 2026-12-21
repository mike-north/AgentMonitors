## 2026-12-21 — Confirm restart-sweep reaps within a bounded re-read (008 §4.2) — Refs #791

The restart sweep read each SIGKILLed target's state once, immediately after kill(2). That call
only queues the signal, so on a loaded host the target could still read as running and the sweep
recorded `failed` ("termination could not be confirmed (running)") for a process that died moments
later. The sweep now re-reads only targets that still read as running, sending no further signal,
for at most 2 seconds per signal batch. `reaped` still requires terminal evidence, and termination
that is unconfirmed at the deadline is still `failed`.

Validated by a journal unit case (running, running, then terminated is `reaped` with one SIGKILL)
and by the restart-sweep reconciliation cases under CPU load.
