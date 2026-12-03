## 2026-11-30 — Synchronous store writer callbacks (002 §2) — Refs #711

Both package-private writer entry points reject `unknown` and `any` callback returns and visible
return branches with a `then` member. Runtime checks cover thenables hidden by `void` return
compatibility, an already-widened `object` return, or overload inference. Effects scheduled by the
callback fall outside the return type.

