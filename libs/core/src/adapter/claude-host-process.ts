/**
 * Claude Code host-process detection (002 §6.3, Refs #396, step 1).
 *
 * A Claude Code hook records which process hosts its session, so the daemon
 * can later judge the session's liveness by that process. Only the Claude Code
 * CLI surface has a detector, and even that runs only when the surface is on
 * the verified list. The list is empty by default: until a live trace has
 * confirmed how each surface runs its hooks, every Claude surface records
 * `unknown`, and a session with unknown liveness is never retired for host
 * loss.
 */
import {
  commandName,
  detectHostProcess,
  type HostAncestryEntry,
  type HostAncestryReader,
  type HostArgumentsReader,
  type HostProcessEvidence,
  type HostProcessSignature,
} from '../process/host-process.js';

/**
 * The Claude Code surface that ran a hook, from the `CLAUDE_CODE_ENTRYPOINT`
 * variable Claude Code sets for the processes it starts: `cli` for the
 * terminal CLI, other values for the SDK, IDE and desktop surfaces.
 *
 * @public
 */
export type ClaudeCodeSurface = 'claude-code-cli' | `claude-code:${string}`;

/**
 * Surfaces whose host-process detection has been confirmed by a live trace.
 * Empty: no surface is verified yet, so detection never runs by default.
 *
 * This is also the daemon's authority for suspending a session on host loss
 * (002 §6.3): the environment switch below only enables the detection trace and
 * never reaches the daemon's check.
 *
 * @internal
 */
export const VERIFIED_CLAUDE_HOST_SURFACES: ReadonlySet<ClaudeCodeSurface> =
  new Set<ClaudeCodeSurface>();

/**
 * Internal switch for the live verification trace: a comma-separated list of
 * surfaces to treat as verified, added to {@link VERIFIED_CLAUDE_HOST_SURFACES}.
 * Not a user setting.
 *
 * @internal
 */
export const VERIFIED_HOST_SURFACES_ENV =
  'AGENTMONITORS_INTERNAL_VERIFIED_HOST_SURFACES';

/** Shells and launchers Claude Code may run a hook command under. */
const INTERMEDIARY_COMMANDS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'ksh',
  'env',
  'node',
  'npm',
  'npx',
  'pnpm',
]);

/** Interpreters and package runners an npm-installed `claude` shows as its command. */
const LAUNCHER_COMMANDS: ReadonlySet<string> = new Set([
  'node',
  'nodejs',
  'npx',
  'npm',
]);

/**
 * Whether a command line is a Claude Code CLI entrypoint run by an
 * interpreter: an argument whose path names the `claude` bin or the
 * `@anthropic-ai/claude-code` package.
 */
function isClaudeCodeEntrypoint(args: string): boolean {
  return args
    .split(/\s+/)
    .some(
      (arg) =>
        /(^|[/\\])claude(\.m?js|\.cjs)?$/.test(arg) ||
        /@anthropic-ai[/\\]claude-code(?:[/\\]|$)/.test(arg),
    );
}

/**
 * Process signature of the Claude Code CLI: the `claude` command. Hooks run
 * under shells and package-runner launchers, which the walk climbs through.
 *
 * @internal
 */
export const claudeCodeCliSignature: HostProcessSignature = {
  hostLabel: 'Claude Code',
  isHost: (entry: HostAncestryEntry) => commandName(entry) === 'claude',
  isIntermediary: (entry: HostAncestryEntry) =>
    INTERMEDIARY_COMMANDS.has(commandName(entry)),
  needsArguments: (entry: HostAncestryEntry) =>
    LAUNCHER_COMMANDS.has(commandName(entry)),
  isHostByArguments: (_entry: HostAncestryEntry, args: string) =>
    isClaudeCodeEntrypoint(args),
};

/**
 * Classify the Claude Code surface that ran this hook from its environment.
 *
 * @public
 */
export function claudeCodeSurface(
  env: Readonly<Record<string, string | undefined>>,
): ClaudeCodeSurface {
  const entrypoint = env['CLAUDE_CODE_ENTRYPOINT'];
  if (entrypoint === 'cli') return 'claude-code-cli';
  return `claude-code:${entrypoint === undefined || entrypoint === '' ? 'unknown-entrypoint' : entrypoint}`;
}

function verifiedSurfaces(
  env: Readonly<Record<string, string | undefined>>,
): ReadonlySet<string> {
  const extra = (env[VERIFIED_HOST_SURFACES_ENV] ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '');
  return new Set<string>([...VERIFIED_CLAUDE_HOST_SURFACES, ...extra]);
}

/**
 * Record the host process of the Claude Code session whose hook is running.
 *
 * Returns `unknown` without reading any process when the surface has no
 * detector or is not verified; otherwise walks the hook's ancestry
 * ({@link detectHostProcess}). Never throws.
 *
 * @public
 */
export async function detectClaudeCodeHostProcess(options: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly selfPid: number;
  readonly read?: HostAncestryReader;
  readonly readArguments?: HostArgumentsReader;
  readonly budgetMs?: number;
}): Promise<HostProcessEvidence> {
  const surface = claudeCodeSurface(options.env);
  if (surface !== 'claude-code-cli') {
    return {
      kind: 'unknown',
      reason: `host-process detection is not available for the ${surface} surface`,
    };
  }
  if (!verifiedSurfaces(options.env).has(surface)) {
    return {
      kind: 'unknown',
      reason: `host-process detection for ${surface} is not yet verified by a live trace`,
    };
  }
  const evidence = await detectHostProcess({
    selfPid: options.selfPid,
    signature: claudeCodeCliSignature,
    ...(options.read ? { read: options.read } : {}),
    ...(options.readArguments ? { readArguments: options.readArguments } : {}),
    ...(options.budgetMs !== undefined ? { budgetMs: options.budgetMs } : {}),
  });
  // The surface travels with the evidence so the daemon can check it against
  // its own code-level list (002 §6.3).
  return evidence.kind === 'identified' ? { ...evidence, surface } : evidence;
}
