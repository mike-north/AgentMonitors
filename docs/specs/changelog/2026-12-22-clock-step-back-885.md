## 2026-12-22 — Clock steps back no longer stop monitors (002 §1.1.7, §2.1, §2.2, §4.2, §4.3, §9.1) — Refs #885

After the system clock stepped back, a last attempt or deadline in the future held a monitor or its
accepted events until the clock caught up. A future interval attempt is now due, a cron attempt more
than a minute ahead no longer blocks matching minutes, and debounce and throttle deadlines whose own
observation is in the future are capped at one window from now. A retry deadline beyond its own
backoff is due, and a high event acquired in the future is settled. §2.2's
one-acquisition-per-minute rule now covers corrections of up to a minute; after a larger step an
earlier minute can acquire again. An observation made after the step takes the time of its
object's latest observation that was stored, held or retained for a retry when its poll started, so the newest state stays
last for `net` endpoints, cursors and listings, however long the poll takes.
