import type {
  AgentLifecycleEvent,
  OpenSessionInput,
  SessionHookState,
} from '../runtime/types.js';

export interface AgentRuntimeAdapter {
  readonly name: string;
  /** Host hooks for lifecycle bookkeeping; unsupported points are omitted. A hook mapping does not establish advisory injection. */
  readonly hookEventMap: Partial<Record<AgentLifecycleEvent, string>>;
  defaultHookStatePath(input: {
    workspacePath?: string;
    hostSessionId: string;
  }): string;
  createSessionInput(input: {
    hostSessionId: string;
    agentIdentity?: string;
    role?: 'lead' | 'subagent';
    workspacePath?: string;
    hookStatePath?: string;
  }): OpenSessionInput;
  materializeHookState(state: SessionHookState): Record<string, unknown>;
}
