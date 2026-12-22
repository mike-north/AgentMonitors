## 2026-12-22 — Specs reconciled with shipped behavior (004 §5) — Refs #431

Every spec was read claim by claim against the code. These edits correct descriptions; they do not
change runtime behavior. Where the code falls short of a rule, the rule stands.

- **Citations.** `Verified:` references name files and symbols instead of line numbers, and point
  at code and tests that exist.
- **Now marked _current_.** 001 §5.1 and §5.2 headings, 004 §2.2 Shape and payload validation,
  006 §4 channel transport, 007 §4 ephemeral monitors, and 008 §9 and §10.
- **Now marked _target_.** Applying `payload.encoding` (001 §5.2), the user-level
  `workspacePath: null` rule (003 §2.2), the channel's workspace-binding fallback (006 §4.4), per-item derived
  facts and the `artifact` payload handle (002 §1.1.4, §1.1.6), and resolving the declaring session
  through the adapter (007 §4.2). None of these was built.
- **Shape example.** 001 §5.1 adds milliseconds to `now`; `validate` rejects literals such as `48h`.
- **Failed observations.** 002 §15 and 003 §6.5 say that a failed attempt consumes its cadence
  slot, as 002 §2.1 already did. They no longer say it is retried on every daemon tick.
- **Verify artifacts.** 002 §2.8 says a suspended owner session still counts as present.
- **Projection.** 002 §6 lists the ephemeral, post and retry exceptions to workspace projection.
- **Schema appendix.** 002 §15 covers the `monitor_acquisition`, `ephemeral_monitors` and
  `object_event_suppressions` tables, and the columns, ID formats and time units in use.
- **Commands.** 005 lists every shipped command in Appendix A and describes the store fallback
  used when no daemon is running.
- **Validation scenarios.** 004 §3.3 matches the normal-urgency rules in 002 §9.2.
