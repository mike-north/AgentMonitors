# Adapters and delivery

Delivery is how a durable event reaches an agent. The runtime decides what is pending and when;
an **adapter** maps that onto one host's lifecycle, and a **transport** carries it (hook output,
or a channel). Contracts: [002 §9 and §11](../../../../docs/specs/002-runtime-delivery.md) for
lifecycles and adapters, [006](../../../../docs/specs/006-agent-integration.md) for transports and
the plugin, [007](../../../../docs/specs/007-agent-facing-interaction.md) for what an agent can do
in response.

## Where code goes

- Host-specific names and behavior (hook event names, transcript formats, payload fields) live in
  that host's adapter in `libs/core/src/adapter/` (`claude.ts`, `codex.ts`). The runtime core stays
  host-agnostic. A new host is a new adapter that satisfies `AgentRuntimeAdapter` in
  `adapter/types.ts`; `adapter-contract.type-test.ts` checks the shape.
- The hook commands (`hook deliver`, `session start`, `session end`) and the channel server live in
  `apps/cli`. They call core; they do not decide delivery policy themselves.
- `agent-plugins/agentmonitors/` is the Claude Code plugin users install: `hooks/hooks.json`, the
  channel MCP config and the `setup-monitors` skill. `pnpm check:aipm` validates it. A change to a
  hook command string here changes what every installed user runs.

## Rules that are easy to break

- **Hook input arrives as JSON on stdin**, not in environment variables. `session_id`,
  `hook_event_name` and `cwd` come from the payload
  ([006 §5.0](../../../../docs/specs/006-agent-integration.md)). There is no session-id
  environment variable to fall back on.
- **Emit nothing for an event that ignores `additionalContext`**
  ([006 §5.4](../../../../docs/specs/006-agent-integration.md)). Hooks are advisory and must never
  block the host or fail its turn.
- **Claiming is not acknowledging.** An unacknowledged claim expires back to pending and is
  delivered again ([002 §7.1](../../../../docs/specs/002-runtime-delivery.md)). A transport claims
  only what it actually renders, so truncation never loses an event
  ([006 §5.5](../../../../docs/specs/006-agent-integration.md)).
- **Urgency is three-valued and separate from format.** `low`, `normal` and `high` are all
  first-class, and `high` waits out a 15 second settle by default, so it is not instant
  ([002 §9](../../../../docs/specs/002-runtime-delivery.md)).
- **Lead sessions only.** Events project into lead sessions; subagent sessions are tracked but not
  projected to.
- **Delivered text stands on its own.** Attribution belongs to the transport, and the rendered
  text must make sense without it ([006 §5.1.1](../../../../docs/specs/006-agent-integration.md)).

## Testing

Test the real input contract: pipe the actual stdin JSON a host sends into the built CLI, and run
the exact command strings from `hooks.json`, rather than calling an internal function with a
hand-built object. `apps/cli/src/delivery-parity.integration.test.ts` and
`scripts/test-e2e-fresh-install-hooks.mjs` (`pnpm test:e2e-fresh-install-hooks`) show the pattern.
Delivery tests that start a daemon run in the serial suite.
