## 2026-11-29 — Stable Codex hook command identity (005 §2 and §15, 006 §11.8) — Refs #700

Codex bootstrap records the installing Node and CLI entry as absolute shell arguments, migrates
legacy commands, and asks for renewed hook approval. Doctor checks the referenced installation.
Temporary runner locations and Windows are refused rather than persisting an unreliable command.
The runner check includes Bunx cache layouts; commands target Codex's default login-shell invocation.
Migrations preserve unrelated approval indices.
Backslash and Codex-home paths are refused, Bunx matching is bounded, and versions use SemVer precedence.
Canonical hook commands now carry a stable shell-comment ownership marker, allowing diagnosis and
rebinding after their original CLI package is removed. Package identity remains a doctor check.
The marker is reserved and versioned; init and doctor share package eligibility. Invalid hook JSON
reports a path-specific repair as a failure when setup is required and otherwise as a skip. `.zip`
directories remain eligible for persistent installs while Yarn archive paths are refused.
Doctor omits JSON source excerpts from parse diagnostics, and the archive check examines every
archive-shaped component, including paths containing newlines.
The version floor applies only to a CLI entry whose real path differs from the running doctor.

