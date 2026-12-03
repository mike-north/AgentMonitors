import { defaultHookStatePath } from './hook-state-path.js';
import type { AgentRuntimeAdapter } from './types.js';
import type { AgentLifecycleEvent } from '../runtime/types.js';

/** The built-in host adapter supplies a hook for every lifecycle point. */
export const claudeCodeAdapter: AgentRuntimeAdapter & {
  readonly hookEventMap: Record<AgentLifecycleEvent, string>;
} = {
  name: 'claude-code',
  hookEventMap: {
    'session-opened': 'SessionStart',
    'session-dormant': 'SessionEnd',
    'turn-interruptible': 'PreToolUse',
    'turn-ended': 'Stop',
    'turn-idle': 'TeammateIdle',
    'pre-compact': 'PreCompact',
    'post-compact': 'PostCompact',
  },
  defaultHookStatePath,
  createSessionInput(input) {
    const resolvedHookStatePath =
      input.hookStatePath ??
      this.defaultHookStatePath(
        input.workspacePath
          ? {
              workspacePath: input.workspacePath,
              hostSessionId: input.hostSessionId,
            }
          : { hostSessionId: input.hostSessionId },
      );
    return {
      adapter: 'claude-code',
      hostSessionId: input.hostSessionId,
      agentIdentity: input.agentIdentity ?? input.hostSessionId,
      role: input.role ?? 'lead',
      ...(input.workspacePath ? { workspacePath: input.workspacePath } : {}),
      hookStatePath: resolvedHookStatePath,
    };
  },
  materializeHookState(state) {
    return {
      sessionId: state.sessionId,
      updatedAt: state.updatedAt,
      unread: state.unread,
      hasPendingHigh: state.hasPendingHigh,
      hasPendingNormal: state.hasPendingNormal,
      hasPendingLow: state.hasPendingLow,
      latestHighTitles: state.latestHighTitles,
    };
  },
};
