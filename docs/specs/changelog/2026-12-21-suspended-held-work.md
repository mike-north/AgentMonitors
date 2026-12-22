## 2026-12-21 — Held notify work across suspension, resume and expiry (002 §6.4) — Refs #636

- **Resume.** An overdue debounce batch releases on the first tick after resume, ahead of what that
  tick newly observes. A rollup batch has no deadline and releases at its next window.
- **Expiry.** Retiring an expired suspension records `discarded-on-retirement`.
- **Sweep race (current).** The inactivity reap and expiry both re-check, inside the retirement
  transaction, the condition that listed the session, so a session touched, resumed or suspended
  again since then keeps its watches and held work.
- **Status.** The suspension and expiry rules are inert in released builds until a host surface is
  verified (§6.3, #831). Cancel, explicit end and inactivity retirement are current.

Validated by `libs/core/src/runtime/suspended-held-work.test.ts`.
