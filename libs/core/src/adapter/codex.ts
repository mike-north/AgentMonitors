/** Lifecycle mapping and hook-state projection for Codex sessions. */
import { defaultHookStatePath } from './hook-state-path.js';
import type { AgentRuntimeAdapter } from './types.js';

/**
 * The built-in Codex host adapter: lifecycle bookkeeping for the hooks Codex fires, and its
 * hook-state projection path.
 *
 * @public
 */
export const codexAdapter: AgentRuntimeAdapter = {
  name: 'codex',
  // experiments/host-probe/results/codex-cli-0.172.0.json: hooks has no idle hook.
  hookEventMap: {
    // experiments/host-probe/results/codex-cli-0.172.0.json: hooks.SessionStart.fired
    'session-opened': 'SessionStart',
    // experiments/host-probe/results/codex-cli-0.172.0.json: hooks.SessionEnd.fired
    'session-dormant': 'SessionEnd',
    // experiments/host-probe/results/codex-cli-0.172.0.json: hooks.PreToolUse.fired
    'turn-interruptible': 'PreToolUse',
    // experiments/host-probe/results/codex-cli-0.172.0.json: hooks.Stop.fired
    'turn-ended': 'Stop',
    // experiments/host-probe/results/codex-cli-0.172.0.json: hooks.PreCompact.fired
    'pre-compact': 'PreCompact',
    // experiments/host-probe/results/codex-cli-0.172.0.json: hooks.PostCompact.fired
    'post-compact': 'PostCompact',
  },
  // A separate directory prevents equal host IDs from sharing Claude projections.
  defaultHookStatePath(input) {
    return defaultHookStatePath(input, 'codex-sessions');
  },
  createSessionInput(input) {
    return {
      adapter: 'codex',
      hostSessionId: input.hostSessionId,
      agentIdentity: input.agentIdentity ?? input.hostSessionId,
      role: input.role ?? 'lead',
      ...(input.workspacePath ? { workspacePath: input.workspacePath } : {}),
      hookStatePath: input.hookStatePath ?? this.defaultHookStatePath(input),
    };
  },
  materializeHookState(state) {
    return { ...state };
  },
};
