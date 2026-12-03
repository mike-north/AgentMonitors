/** Environment evidence and advisory findings for workspace diagnostics. */
import {
  accessSync,
  closeSync,
  constants,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { LocalState } from './local-state.js';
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
  env: NodeJS.ProcessEnv;
  dataRoot: DataRootResolution;
  localState: LocalState;
  cliVersion: string;
  daemonVersion: string | undefined;
  channelVersion: string | undefined;
  daemonBinary?: string | undefined;
  daemonDataRoot?: string | undefined;
  socketPath?: string | undefined;
  dbPath?: string | undefined;
  /** Canonical workspace socket, including any short-path fallback. */
  derivedSocket?: string | undefined;
  tempRoots: readonly string[];
  readFile: (file: string) => string;
  realpath: (file: string) => string;
  lookup: (name: string, searchPath: string) => string | undefined;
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
  daemon: { binary: string | null; dataRoot: string | null };
  selectedPaths: { socket: string | null; db: string | null };
  findings: EnvironmentFinding[];
}

/** Resolve a path when possible while retaining unavailable path evidence. */
function resolved(
  value: string,
  realpath: EnvironmentInput['realpath'],
): string {
  try {
    return realpath(value);
  } catch {
    return path.resolve(value);
  }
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

/** Inspect only a shebang; unreadable files do not establish a wrapper. */
function shellScript(
  file: string | undefined,
  readFile: EnvironmentInput['readFile'],
): boolean {
  if (!file) return false;
  try {
    return /^#![^\n]*\b(?:ba|z|da|k)?sh\b/.test(readFile(file));
  } catch {
    return false;
  }
}

/** Build evidence and warnings without consulting global process state. @internal */
export function collectEnvironment(input: EnvironmentInput): EnvironmentReport {
  const invoked = input.argv[1];
  const binary = invoked ? resolved(invoked, input.realpath) : undefined;
  const pathEntry = input.lookup('agentmonitors', input.env['PATH'] ?? '');
  const pathReal = pathEntry ? resolved(pathEntry, input.realpath) : undefined;
  const findings: EnvironmentFinding[] = [];
  if (
    shellScript(invoked, input.readFile) ||
    shellScript(pathEntry, input.readFile) ||
    (binary && pathReal && binary !== pathReal)
  ) {
    findings.push({
      code: 'binary-wrapper',
      detail: `Invoked ${invoked ?? 'unknown'} (resolved ${binary ?? 'unknown'}); PATH selects ${pathEntry ?? 'unknown'} (resolved ${pathReal ?? 'unknown'}).`,
      remediation:
        'Remove the shell wrapper or adjust PATH to select the intended installation, then restart sessions and the daemon.',
    });
  }
  const dataRoot = resolved(input.dataRoot.path, input.realpath);
  if (
    input.tempRoots.some((root) =>
      contains(resolved(root, input.realpath), dataRoot),
    )
  ) {
    findings.push({
      code: 'data-root-temporary',
      detail: `Data root ${input.dataRoot.path} resolves under a temporary directory.`,
      remediation:
        'Set XDG_DATA_HOME to a durable directory and restart the daemon and sessions.',
    });
  }
  const pins = [
    ['socket', input.localState.socket],
    ['db', input.localState.db],
  ] as const;
  const outside = pins.filter(
    ([key, value]) =>
      value !== undefined &&
      !contains(dataRoot, resolved(value, input.realpath)) &&
      !(
        key === 'socket' &&
        input.derivedSocket &&
        resolved(value, input.realpath) ===
          resolved(input.derivedSocket, input.realpath)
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
  if (
    input.daemonBinary &&
    binary &&
    resolved(input.daemonBinary, input.realpath) !== binary
  ) {
    findings.push({
      code: 'daemon-binary-mismatch',
      detail: `Daemon binary ${input.daemonBinary} differs from CLI ${binary}.`,
      remediation:
        'Stop the daemon and restart it using the intended CLI installation.',
    });
  }
  if (
    input.daemonDataRoot &&
    resolved(input.daemonDataRoot, input.realpath) !== dataRoot
  ) {
    findings.push({
      code: 'daemon-root-mismatch',
      detail: `Daemon data root ${input.daemonDataRoot} differs from CLI data root ${input.dataRoot.path}.`,
      remediation:
        'Align HOME and XDG_DATA_HOME for the CLI, hooks and daemon, then restart the daemon and sessions.',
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
    },
    findings,
  };
}

/** Format exactly the evidence and warnings carried by the structured report. @internal */
export function renderEnvironment(report: EnvironmentReport): string {
  return [
    'Environment:',
    `  Binary: ${report.binary.invoked ?? 'unknown'} (resolved: ${report.binary.resolved ?? 'unknown'}; launcher: ${report.binary.launcher ?? 'unknown'}; PATH: ${report.binary.pathEntry ?? 'unknown'})`,
    `  Data root: ${report.dataRoot.path} (${report.dataRoot.source})`,
    `  Selected socket: ${report.selectedPaths.socket ?? 'unknown'}; db: ${report.selectedPaths.db ?? 'unknown'}`,
    `  local.md socket: ${report.localPins.socket ?? 'not pinned'}; db: ${report.localPins.db ?? 'not pinned'}`,
    `  Daemon: binary ${report.daemon.binary ?? 'unknown'}; data root ${report.daemon.dataRoot ?? 'unknown'}`,
    `  Versions: CLI ${report.versions.cli}; daemon ${report.versions.daemon ?? 'unknown'}; channel ${report.versions.channel ?? 'unknown'}`,
    ...report.findings.flatMap((finding) => [
      `  Warning [${finding.code}]: ${finding.detail}`,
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
      return candidate;
    } catch {
      /* Continue through PATH. */
    }
  }
  return undefined;
}

/** Live filesystem dependencies for a diagnostic invocation. @internal */
export const environmentSystem = {
  readFile: (file: string): string => {
    const fd = openSync(file, 'r');
    try {
      const buffer = Buffer.alloc(4096);
      const length = readSync(fd, buffer, 0, buffer.length, 0);
      return buffer.toString('utf8', 0, length);
    } finally {
      closeSync(fd);
    }
  },
  realpath: realpathSync,
  lookup: lookupExecutable,
  tempRoots: [
    os.tmpdir(),
    '/tmp',
    '/private/tmp',
    '/var/folders',
    '/private/var/folders',
  ],
};
