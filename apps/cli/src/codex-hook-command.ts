/** Identity and POSIX shell representation of the CLI installed in Codex hooks. */
import {
  accessSync,
  constants,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Codex events map to CLI actions; this is also the legacy command inventory. @internal */
export const CODEX_HOOK_ACTIONS: Readonly<Record<string, string>> = {
  SessionStart: 'session-start',
  UserPromptSubmit: 'deliver',
  PreToolUse: 'deliver',
  PostToolUse: 'deliver',
  PreCompact: 'pre-compact',
  PostCompact: 'post-compact',
  SessionEnd: 'session-end',
};

/** Shell comment marks ownership even after the referenced installation is removed. @internal */
export const CODEX_HOOK_MARKER = '# agentmonitors:codex-hook:v1';

/**
 * Runner-owned directories, not general cache names. npm's libnpmexec uses
 * cache/_npx/<hash>; pnpm's dlx implementation uses cache/dlx/<hash>/<time-pid>;
 * Yarn 4's dlx uses xfs-<random>/dlx-<pid>; its PnP archive paths also need
 * Yarn's filesystem hook and cannot be run directly by plain Node. Sources: npm libnpmexec
 * lib/index.js and @npmcli/config definitions; pnpm dlx.js; Yarn Berry
 * plugin-dlx/sources/commands/dlx.ts and fslib xfs.ts. Bun's .bunx-<uid>
 * cache and older bunx-<uid>-<package> temp directory are documented by
 * oven-sh/bun @ 5b241789450b src/runtime/cli/bunx_command.rs and
 * src/runtime/cli/package_manager_command.rs. @internal
 */
export const TEMPORARY_RUNNER_PATHS: readonly RegExp[] = [
  /(?:^|\/)_npx\/[a-f0-9]+\/node_modules\//,
  /(?:^|\/)dlx\/[a-f0-9]+\/[a-f0-9]+-[a-f0-9]+\/node_modules\//,
  /(?:^|\/)xfs-[a-f0-9]+\/dlx-\d+\//,
  /(?:^|\/)\.bunx-\d+\/(?:@[^/]+\/[^/]+|[^/]+)\/node_modules\//,
  /(?:^|\/)bunx-\d+-(?:@[^/]+\/[^/]+|[^/]+)\/node_modules\//,
];

/** Yarn PnP archive entries require its filesystem hook; directories are ordinary installs. */
function hasYarnArchiveEntry(entry: string): boolean {
  const parts = entry.split('/');
  for (let index = 0; index < parts.length - 1; index++) {
    if (
      !parts[index]?.endsWith('.zip') ||
      !parts.slice(index + 1).includes('node_modules')
    )
      continue;
    const archive = parts.slice(0, index + 1).join('/');
    try {
      if (!statSync(archive).isDirectory()) return true;
    } catch {
      // A virtual or absent archive path cannot be executed by plain Node.
      return true;
    }
  }
  return false;
}

/** Reject paths whose owning package runner can delete the installed entry. @internal */
export function assertPersistentCodexEntry(entry: string): void {
  if (
    TEMPORARY_RUNNER_PATHS.some((pattern) => pattern.test(entry)) ||
    hasYarnArchiveEntry(entry)
  )
    throw new Error(
      'Codex hooks would stop working when the package runner cache is cleared. Install @agentmonitors/cli persistently, then run agentmonitors init --host codex.',
    );
}

/** The bundle's native filename preserves literal backslashes that file URLs normalize. */
function cliModuleFile(): string {
  return typeof __filename === 'string'
    ? __filename
    : fileURLToPath(import.meta.url);
}

/** Apply the same lexical and resolved Codex-home boundary to all paths. @internal */
export function insideCodexHome(file: string, home?: string): boolean {
  if (!home) return false;
  let canonicalHome = path.resolve(home);
  try {
    canonicalHome = realpathSync(home);
  } catch {
    /* A missing home still has a lexical boundary. */
  }
  const roots = [path.resolve(home), canonicalHome];
  const contained = (candidate: string): boolean =>
    roots.some((root) => {
      const relative = path.relative(root, candidate);
      return (
        relative === '' ||
        (relative !== '..' &&
          !relative.startsWith(`..${path.sep}`) &&
          !path.isAbsolute(relative))
      );
    });
  const absolute = path.resolve(file);
  if (contained(absolute)) return true;
  try {
    return contained(realpathSync(file));
  } catch {
    return false;
  }
}

/** Ensure a persisted identity can be diagnosed and interpreted by all supported shells. @internal */
export function assertCodexCliPaths(
  node: string,
  entry: string,
  home?: string,
): void {
  if (node.includes('\\') || entry.includes('\\'))
    throw new Error(
      'Codex hook paths containing a backslash are not portable across shells. Install and run the CLI from paths without backslashes.',
    );
  if (insideCodexHome(node, home) || insideCodexHome(entry, home))
    throw new Error(
      'Codex hook Node or CLI entry is inside the Codex home and cannot be inspected safely. Install the CLI and Node outside the Codex home and run agentmonitors init --host codex.',
    );
}

/** Find the nearest package manifest without reading the protected Codex home. */
function cliManifest(
  entry: string,
  home?: string,
): Record<string, unknown> | undefined {
  if (insideCodexHome(entry, home)) return undefined;
  let resolved = path.resolve(entry);
  try {
    resolved = realpathSync(entry);
  } catch {
    /* An absent entry may retain its package manifest. */
  }
  let directory = path.dirname(resolved);
  for (;;) {
    const manifest = path.join(directory, 'package.json');
    if (insideCodexHome(manifest, home)) return undefined;
    try {
      if (!statSync(manifest).isFile()) return undefined;
      const pkg: unknown = JSON.parse(readFileSync(manifest, 'utf8'));
      return pkg && typeof pkg === 'object' && !Array.isArray(pkg)
        ? (pkg as Record<string, unknown>)
        : undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/** Identify the package containing an entry without executing it. @internal */
export function readCodexCliPackage(
  entry: string,
  home?: string,
): Record<string, unknown> | undefined {
  const pkg = cliManifest(entry, home);
  return pkg?.['name'] === '@agentmonitors/cli' ? pkg : undefined;
}

/** Ownership is the legacy literal or a canonical command bearing our durable marker. @internal */
export function isOwnedCodexHook(command: string, event: string): boolean {
  const action = CODEX_HOOK_ACTIONS[event];
  if (!action) return false;
  if (command === `agentmonitors hook ${action} --host codex`) return true;
  const parsed = parseCodexHookCommand(command);
  return parsed?.action === action;
}

/** The bundled module is the actual CLI entry, including when a launcher invoked it. @internal */
export function runningCodexCli(): { node: string; entry: string } {
  if (process.platform === 'win32')
    throw new Error(
      'Codex workspace hooks are POSIX-only for now. On Windows, run init --host codex in a supported POSIX workspace.',
    );
  const node = realpathSync(process.execPath);
  const modulePath = cliModuleFile();
  assertCodexCliPaths(node, modulePath);
  assertPersistentCodexEntry(modulePath);
  let entry: string;
  try {
    entry = realpathSync(modulePath);
  } catch {
    throw new Error(
      'Cannot resolve a persistent CLI entry for Codex hooks. Install @agentmonitors/cli persistently, then run agentmonitors init --host codex.',
    );
  }
  assertPersistentCodexEntry(entry);
  assertCodexCliPaths(node, entry);
  return { node, entry };
}

/** Single quotes give the POSIX shell literal paths, including embedded quotes. */
function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Build the canonical form for Codex's default POSIX hook shell ($SHELL -lc). @internal */
export function buildCodexHookCommand(
  node: string,
  entry: string,
  action: string,
): string {
  assertCodexCliPaths(node, entry);
  if (
    !path.isAbsolute(node) ||
    !path.isAbsolute(entry) ||
    !Object.values(CODEX_HOOK_ACTIONS).includes(action) ||
    node.includes('\0') ||
    entry.includes('\0')
  )
    throw new Error('Invalid Codex hook command identity');
  return `${quote(node)} ${quote(entry)} hook ${action} --host codex ${CODEX_HOOK_MARKER}`;
}

/** Parse only commands that the builder could have emitted; never evaluate shell text. @internal */
export function parseCodexHookCommand(
  command: string,
): { node: string; entry: string; action: string } | undefined {
  if (!command.endsWith(` ${CODEX_HOOK_MARKER}`)) return undefined;
  const executable = command.slice(0, -(CODEX_HOOK_MARKER.length + 1));
  const match =
    /^('(?:[^']|'\\'')*') ('(?:[^']|'\\'')*') hook (session-start|deliver|pre-compact|post-compact|session-end) --host codex$/.exec(
      executable,
    );
  if (
    match?.[1] === undefined ||
    match[2] === undefined ||
    match[3] === undefined
  )
    return undefined;
  const unquote = (value: string): string =>
    value.slice(1, -1).replaceAll("'\\''", "'");
  const node = unquote(match[1]);
  const entry = unquote(match[2]);
  const action = match[3];
  try {
    return path.isAbsolute(node) &&
      path.isAbsolute(entry) &&
      `${quote(node)} ${quote(entry)} hook ${action} --host codex` ===
        executable
      ? { node, entry, action }
      : undefined;
  } catch {
    return undefined;
  }
}

/** Classify an installed command without executing the referenced program. @internal */
export function inspectCodexHookCommand(
  command: string,
  forbiddenRoot?: string,
): {
  kind:
    | 'legacy'
    | 'node'
    | 'entry'
    | 'package'
    | 'version'
    | 'backslash'
    | 'different'
    | 'current'
    | 'unknown';
} {
  if (
    Object.values(CODEX_HOOK_ACTIONS).some(
      (action) => command === `agentmonitors hook ${action} --host codex`,
    )
  )
    return { kind: 'legacy' };
  const parsed = parseCodexHookCommand(command);
  if (!parsed) return { kind: 'unknown' };
  if (parsed.node.includes('\\') || parsed.entry.includes('\\'))
    return { kind: 'backslash' };
  const forbidden = (file: string): boolean =>
    insideCodexHome(file, forbiddenRoot);
  try {
    if (forbidden(parsed.node) || forbidden(realpathSync(parsed.node)))
      return { kind: 'node' };
    if (!statSync(parsed.node).isFile()) return { kind: 'node' };
    accessSync(parsed.node, constants.X_OK);
  } catch {
    return { kind: 'node' };
  }
  let entry: string;
  try {
    if (forbidden(parsed.entry)) return { kind: 'entry' };
    entry = realpathSync(parsed.entry);
    if (forbidden(entry) || !statSync(entry).isFile()) return { kind: 'entry' };
    accessSync(entry, constants.R_OK);
  } catch {
    return { kind: 'entry' };
  }
  const own = realpathSync(cliModuleFile());
  // Both entries are real paths: the running CLI proves its own capability even
  // before its version is released. Only a different entry needs the floor check.
  const pkg = readCodexCliPackage(entry, forbiddenRoot);
  if (!pkg) return { kind: 'package' };
  if (entry === own) return { kind: 'current' };
  const version = pkg['version'];
  // Validate SemVer identifiers, then compare with the 0.14.0 stable floor.
  const match =
    typeof version === 'string'
      ? /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(
          version,
        )
      : null;
  if (
    match?.[1] === undefined ||
    match[2] === undefined ||
    match[3] === undefined ||
    match[4]
      ?.split('.')
      .some(
        (part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith('0'),
      )
  )
    return { kind: 'version' };
  const major = BigInt(match[1]);
  const minor = BigInt(match[2]);
  const patch = BigInt(match[3]);
  // codex-hook-685 is a minor CLI changeset over 0.13.1, producing 0.14.0.
  if (
    major === 0n &&
    (minor < 14n || (minor === 14n && patch === 0n && match[4] !== undefined))
  )
    return { kind: 'version' };
  return { kind: 'different' };
}
