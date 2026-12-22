/** Environment evidence and advisory findings for workspace diagnostics. */
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LocalState } from './local-state.js';
import { resolvePathIdentity } from './workspace-paths.js';
import type { DataRootResolution } from './workspace-paths.js';

/** A diagnostic warning and a concrete next step. @internal */
export interface EnvironmentFinding {
  code: string;
  detail: string;
  remediation: string;
}

/** Inputs are supplied explicitly so inspecting an executable never runs it. @internal */
export interface EnvironmentInput {
  argv: readonly string[];
  cliRealPath?: string | undefined;
  env: NodeJS.ProcessEnv;
  dataRoot: DataRootResolution;
  dataRootRealPath?: string;
  localState: LocalState;
  cliVersion: string;
  daemonVersion: string | undefined;
  channelVersion: string | undefined;
  daemonBinary?: string | undefined;
  daemonDataRoot?: string | undefined;
  /** Database opened by the serving process before it accepted requests. */
  daemonDbPath?: string | undefined;
  socketPath?: string | undefined;
  dbPath?: string | undefined;
  /** Canonical workspace socket, including any short-path fallback. */
  derivedSocket?: string | undefined;
  tempRoots: readonly string[];
  readFile: (file: string) => string;
  realpath: (file: string) => string;
  lookup: (name: string, searchPath: string) => string | undefined;
  /**
   * Why the database at this path could not be opened or created, or
   * `undefined` when nothing blocks it. Omitted, the path is not inspected.
   */
  databaseProblem?: (dbPath: string) => string | undefined;
}

/** Facts retain unknown values rather than implying an absent process agrees. @internal */
export interface EnvironmentReport {
  binary: {
    invoked: string | null;
    resolved: string | null;
    pathEntry: string | null;
    launcher: string | null;
  };
  dataRoot: DataRootResolution;
  localPins: { socket: string | null; db: string | null };
  versions: { cli: string; daemon: string | null; channel: string | null };
  daemon: { binary: string | null; dataRoot: string | null; db: string | null };
  selectedPaths: { socket: string | null; db: string | null };
  findings: EnvironmentFinding[];
}

/** Containment respects path component boundaries. */
function contains(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/**
 * Only literal exports and an unconditional final Node exec provide static
 * evidence about a shell launcher's behavior. Shell expansion and control flow
 * are deliberately opaque to a diagnostic that cannot execute the launcher.
 */
function shellRedirect(
  script: string,
  binary: string,
  input: EnvironmentInput,
): string | undefined {
  const commandLines = script
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  const exec =
    /^exec[ \t]+(?:node|\/[\w./+-]+\/node|"\/[^"$`\\]+\/node"|'\/[^']+\/node')[ \t]+(?:"(\/[^"$`\\]+)"|'(\/[^']+)'|(\/[\w./@+-]+))[ \t]+"\$@"$/.exec(
      commandLines.pop() ?? '',
    );
  const target = exec?.[1] ?? exec?.[2] ?? exec?.[3];
  if (!target) {
    return undefined;
  }
  const assignments = new Map<string, string>();
  for (const line of commandLines) {
    const assignment =
      /^export[ \t]+([A-Za-z_]\w*)=(?:"([^"$`\\]*)"|'([^']*)'|([\w./@+:-]*))$/.exec(
        line,
      );
    const key = assignment?.[1];
    if (!assignment || !key) {
      return undefined;
    }
    assignments.set(key, assignment[2] ?? assignment[3] ?? assignment[4] ?? '');
  }
  const targetReal = resolvePathIdentity(target, input.realpath);
  const delegated = launcherTarget(targetReal, input);
  if (targetReal !== binary && delegated !== binary) {
    return `forwards to ${target}${delegated ? `, which runs ${delegated},` : ''} instead of ${binary}`;
  }
  const overrides = [
    'HOME',
    'XDG_DATA_HOME',
    'AGENTMONITORS_DB',
    'AGENTMONITORS_SOCKET',
  ].filter(
    (key) => assignments.has(key) && assignments.get(key) !== input.env[key],
  );
  return overrides.length ? `overrides ${overrides.join(', ')}` : undefined;
}

/**
 * The CLI entry the published unscoped `agentmonitors` launcher at `entry` runs:
 * the `@agentmonitors/cli` Node would resolve from the launcher's directory.
 * `undefined` when `entry` is not that package's `bin/agentmonitors.cjs` or no
 * CLI is installed for it.
 */
function launcherTarget(
  entry: string,
  input: EnvironmentInput,
): string | undefined {
  const root = path.dirname(path.dirname(entry));
  if (entry !== path.join(root, 'bin', 'agentmonitors.cjs')) {
    return undefined;
  }
  try {
    const manifest = JSON.parse(
      input.readFile(path.join(root, 'package.json')),
    ) as { name?: unknown } | null;
    if (manifest?.name !== 'agentmonitors') {
      return undefined;
    }
  } catch {
    return undefined;
  }
  for (let dir = root; ; dir = path.dirname(dir)) {
    try {
      return input.realpath(
        path.join(dir, 'node_modules/@agentmonitors/cli/dist/index.cjs'),
      );
    } catch {
      if (dir === path.dirname(dir)) {
        return undefined;
      }
    }
  }
}

/** PATH is inspected as an independent launch route without running any entry. */
function pathFinding(
  pathEntry: string,
  binary: string,
  input: EnvironmentInput,
): EnvironmentFinding | undefined {
  const pathReal = resolvePathIdentity(pathEntry, input.realpath);
  const delegated = launcherTarget(pathReal, input);
  if (pathReal === binary || delegated === binary) {
    return undefined;
  }
  let script: string;
  try {
    script = input.readFile(pathReal);
  } catch {
    return undefined;
  }
  const shebang = script.split('\n', 1)[0] ?? '';
  const redirect = /^#![^\n]*\b(?:ba|z|da|k)?sh\b/.test(shebang)
    ? shellRedirect(script, binary, input)
    : /^#![^\n]*\bnode(?:[ \t]|$)/.test(shebang)
      ? `selects ${pathReal}${delegated ? `, which runs ${delegated},` : ''} instead of ${binary}`
      : undefined;
  return redirect
    ? {
        code: 'binary-wrapper',
        detail: `PATH entry ${pathEntry} ${redirect}.`,
        remediation:
          'Adjust PATH or the launcher configuration to use the intended installation and environment, then restart the daemon and affected sessions.',
      }
    : undefined;
}

/** Build evidence and warnings without consulting global process state. @internal */
export function collectEnvironment(input: EnvironmentInput): EnvironmentReport {
  const invoked = input.argv[1];
  const resolve = (value: string): string =>
    resolvePathIdentity(value, input.realpath);
  const binary = input.cliRealPath ?? (invoked ? resolve(invoked) : undefined);
  const searchPath = input.env['PATH'];
  const pathEntry =
    searchPath === undefined
      ? undefined
      : input.lookup('agentmonitors', searchPath);
  const findings: EnvironmentFinding[] = [];
  const wrapper =
    pathEntry && binary ? pathFinding(pathEntry, binary, input) : undefined;
  if (wrapper) {
    findings.push(wrapper);
  }
  const dataRoot = input.dataRootRealPath ?? resolve(input.dataRoot.path);
  const tempRoots = input.tempRoots.map(resolve);
  const isTemporary = (target: string): boolean =>
    tempRoots.some((root) => contains(root, target));
  if (isTemporary(dataRoot)) {
    findings.push({
      code: 'data-root-temporary',
      detail: `Data root ${input.dataRoot.path} resolves under a temporary directory.`,
      remediation:
        'Set XDG_DATA_HOME to a durable directory and restart the daemon and sessions.',
    });
  }
  if (
    input.dbPath &&
    input.dbPath !== ':memory:' &&
    isTemporary(resolve(input.dbPath))
  ) {
    findings.push({
      code: 'database-temporary',
      detail: `Selected database ${input.dbPath} resolves under a temporary directory.`,
      remediation:
        'Choose a durable database path in AGENTMONITORS_DB or the workspace db entry in .claude/agentmonitors.local.md. If the database path is derived, use a durable data root. Restart the daemon after correcting the setting.',
    });
  }
  // Every command that opens the database first creates its directory. A
  // broken symlink or read-only directory makes that fail for the daemon and
  // hooks alike, so name the blocking path here (issue #799).
  const onDiskDb =
    input.dbPath && input.dbPath !== ':memory:' ? input.dbPath : undefined;
  const dbProblem =
    onDiskDb === undefined ? undefined : input.databaseProblem?.(onDiskDb);
  if (onDiskDb !== undefined && dbProblem !== undefined) {
    findings.push({
      code: 'database-path-unusable',
      detail: `Database ${onDiskDb} cannot be opened or created: ${dbProblem}.`,
      remediation:
        'Create the missing directory (or repair the broken link or permissions), or choose a writable database path in AGENTMONITORS_DB or the workspace db entry in .claude/agentmonitors.local.md. A database derived for an enabled workspace follows XDG_DATA_HOME. Restart the daemon and sessions after correcting it.',
    });
  }
  const pins = [
    ['socket', input.localState.socket],
    ['db', input.localState.db],
  ] as const;
  const outside = pins.filter(
    ([key, value]) =>
      value !== undefined &&
      !contains(dataRoot, resolve(value)) &&
      !(
        key === 'socket' &&
        input.derivedSocket &&
        resolve(value) === resolve(input.derivedSocket)
      ),
  );
  if (outside.length) {
    findings.push({
      code: 'local-path-mismatch',
      detail: `Workspace local.md pins outside ${input.dataRoot.path}: ${outside.map(([key, value]) => `${key}=${value ?? ''}`).join(', ')}.`,
      remediation:
        'Correct or remove the socket and db entries in .claude/agentmonitors.local.md, then restart the daemon and sessions.',
    });
  }
  if (
    input.daemonVersion !== undefined &&
    input.daemonVersion !== input.cliVersion
  ) {
    findings.push({
      code: 'daemon-version-mismatch',
      detail: `CLI ${input.cliVersion}; daemon ${input.daemonVersion}.`,
      remediation:
        'Stop the old daemon and restart it using the intended CLI installation.',
    });
  }
  // Compare the serving process's startup paths as reported.
  if (input.daemonBinary && binary && input.daemonBinary !== binary) {
    findings.push({
      code: 'daemon-binary-mismatch',
      detail: `Daemon binary ${input.daemonBinary} differs from CLI ${binary}.`,
      remediation:
        'Stop the daemon and restart it using the intended CLI installation.',
    });
  }
  if (input.daemonDataRoot && input.daemonDataRoot !== dataRoot) {
    findings.push({
      code: 'daemon-root-mismatch',
      detail: `Daemon data root ${input.daemonDataRoot} differs from CLI data root ${input.dataRoot.path}.`,
      remediation:
        'Align HOME and XDG_DATA_HOME for the CLI, hooks and daemon, then restart the daemon and sessions.',
    });
  }
  // The daemon already resolved its database at startup.
  if (
    input.daemonDbPath &&
    input.dbPath &&
    input.daemonDbPath !==
      (input.dbPath === ':memory:' ? input.dbPath : resolve(input.dbPath))
  ) {
    findings.push({
      code: 'daemon-db-mismatch',
      detail: `The daemon opened ${input.daemonDbPath}; the current configuration selects ${input.dbPath}.`,
      remediation:
        'Check AGENTMONITORS_DB and the workspace db entry in .claude/agentmonitors.local.md on both launches. Restart the daemon with the intended database path.',
    });
  }
  return {
    binary: {
      invoked: invoked ?? null,
      resolved: binary ?? null,
      pathEntry: pathEntry ?? null,
      launcher: input.argv[0] ?? null,
    },
    dataRoot: input.dataRoot,
    localPins: {
      socket: input.localState.socket ?? null,
      db: input.localState.db ?? null,
    },
    selectedPaths: {
      socket: input.socketPath ?? null,
      db: input.dbPath ?? null,
    },
    versions: {
      cli: input.cliVersion,
      daemon: input.daemonVersion ?? null,
      channel: input.channelVersion ?? null,
    },
    daemon: {
      binary: input.daemonBinary ?? null,
      dataRoot: input.daemonDataRoot ?? null,
      db: input.daemonDbPath ?? null,
    },
    findings,
  };
}

/** A known mismatch against the serving daemon fails the workspace checks. @internal */
export function isDaemonProvenanceMismatch(code: string): boolean {
  return (
    code === 'daemon-binary-mismatch' ||
    code === 'daemon-root-mismatch' ||
    code === 'daemon-db-mismatch'
  );
}

/**
 * A finding that makes doctor fail: a known mismatch against the serving
 * daemon, or a database path no command can open or create. @internal
 */
export function failsWorkspaceChecks(code: string): boolean {
  return isDaemonProvenanceMismatch(code) || code === 'database-path-unusable';
}

/** Format exactly the evidence and warnings carried by the structured report. @internal */
export function renderEnvironment(report: EnvironmentReport): string {
  return [
    'Environment:',
    `  Binary: ${report.binary.invoked ?? 'unknown'} (resolved: ${report.binary.resolved ?? 'unknown'}; launcher: ${report.binary.launcher ?? 'unknown'}; PATH: ${report.binary.pathEntry ?? 'unknown'})`,
    `  Data root: ${report.dataRoot.path} (${report.dataRoot.source})`,
    `  Selected socket: ${report.selectedPaths.socket ?? 'unknown'}; db: ${report.selectedPaths.db ?? 'unknown'}`,
    `  local.md socket: ${report.localPins.socket ?? 'not pinned'}; db: ${report.localPins.db ?? 'not pinned'}`,
    `  Daemon: binary ${report.daemon.binary ?? 'unknown'}; data root ${report.daemon.dataRoot ?? 'unknown'}; database ${report.daemon.db ?? 'unknown'}`,
    `  Versions: CLI ${report.versions.cli}; daemon ${report.versions.daemon ?? 'unknown'}; channel ${report.versions.channel ?? 'unknown'}`,
    ...report.findings.flatMap((finding) => [
      `  ${failsWorkspaceChecks(finding.code) ? 'Error' : 'Warning'} [${finding.code}]: ${finding.detail}`,
      `    ↳ ${finding.remediation}`,
    ]),
  ].join('\n');
}

/** Find the first executable selected by PATH without running it. @internal */
export function lookupExecutable(
  name: string,
  searchPath: string,
): string | undefined {
  for (const dir of searchPath.split(path.delimiter)) {
    const candidate = path.resolve(dir || '.', name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      /* Continue through PATH. */
    }
  }
  return undefined;
}

/**
 * Explain why `mkdir -p dir` followed by creating a file in `dir` would fail,
 * without creating anything. Walks up to the deepest existing ancestor: each
 * existing component must resolve to a directory, and the directory something
 * new would be made in must be writable. A dangling symlink is the case `mkdir -p` reports as a bare ENOENT.
 * @internal
 */
export function directoryCreationProblem(dir: string): string | undefined {
  const target = path.resolve(dir);
  let current = target;
  for (;;) {
    let isDirectory: boolean;
    try {
      const link = lstatSync(current);
      if (link.isSymbolicLink()) {
        try {
          isDirectory = statSync(current).isDirectory();
        } catch {
          return `${current} is a symbolic link to ${readlinkSync(current)}, which does not exist`;
        }
      } else {
        isDirectory = link.isDirectory();
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // ENOTDIR: a file stands in the path; walking up reports it below.
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return `${current} cannot be inspected (${code ?? String(error)})`;
      }
      const parent = path.dirname(current);
      if (parent === current) return undefined;
      current = parent;
      continue;
    }
    if (!isDirectory) return `${current} is not a directory`;
    try {
      accessSync(current, constants.W_OK | constants.X_OK);
    } catch {
      return `${current} is not writable`;
    }
    return undefined;
  }
}

/**
 * Explain why the database at `dbPath` could not be opened or created, without
 * touching it. An existing file is left to SQLite; a symbolic link to a missing
 * target is refused; a missing file needs a creatable, writable directory.
 * @internal
 */
export function databasePathProblem(dbPath: string): string | undefined {
  const target = path.resolve(dbPath);
  try {
    if (!lstatSync(target).isSymbolicLink()) return undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return directoryCreationProblem(path.dirname(target));
    }
    return `${target} cannot be inspected (${code ?? String(error)})`;
  }
  try {
    statSync(target);
    return undefined;
  } catch {
    return `${target} is a symbolic link to ${readlinkSync(target)}, which does not exist`;
  }
}

/** Live filesystem dependencies for a diagnostic invocation. @internal */
export const environmentSystem = {
  readFile: (file: string): string => {
    const fd = openSync(file, 'r');
    try {
      // A truncated shell launcher cannot prove the final exec is unconditional.
      const buffer = Buffer.alloc(4097);
      const length = readSync(fd, buffer, 0, buffer.length, 0);
      if (length === buffer.length) {
        const firstLine = buffer
          .subarray(0, length)
          .toString('utf8')
          .split('\n', 1)[0];
        return firstLine ?? '';
      }
      return buffer.toString('utf8', 0, length);
    } finally {
      closeSync(fd);
    }
  },
  realpath: realpathSync,
  lookup: lookupExecutable,
  databaseProblem: databasePathProblem,
  tempRoots: [
    os.tmpdir(),
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders',
  ],
};
