---
'@agentmonitors/core': minor
'@agentmonitors/cli': minor
---

Record host-process evidence on Claude Code sessions. The `SessionStart` hook stores the identity of the session's host process, or `unknown` with a reason, in a new schema migration. Detection stays off for every Claude surface until it is verified, so sessions record `unknown` and session lifecycle is unchanged. `session list` shows the evidence, and `@agentmonitors/core` exports `detectHostProcess`, `hostProcessLiveness`, `readHostAncestryEntry`, `detectClaudeCodeHostProcess`, `claudeCodeSurface` and the `HostAncestryEntry`, `HostAncestryLookup`, `HostAncestryReader`, `HostArgumentsReader`, `HostProcessEvidence`, `HostProcessLiveness`, `HostProcessSignature` and `ClaudeCodeSurface` types. The migration is schema version 6.
