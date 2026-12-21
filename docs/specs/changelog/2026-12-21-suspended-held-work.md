## 2026-12-21 — Held notify work across suspension, resume and expiry (002 §6.4) — Refs #636

- **Resume.** An overdue debounce batch releases on the first tick after resume, ahead of what that
  tick newly observes. A rollup batch has no deadline and releases at its next window.
- **Expiry.** Retiring an expired suspension re-reads the session inside the retirement
  transaction, so a resume recorded after the sweep listed it keeps its watches and held work.
- **Status.** Suspension stays inert in released builds until a host surface is verified (§6.3).

Validated by `libs/core/src/runtime/suspended-held-work.test.ts`.
