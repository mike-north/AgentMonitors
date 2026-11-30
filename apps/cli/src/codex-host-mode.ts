/** Record only bounded host-kind evidence for a Codex session's diagnosis. */
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { promisify } from 'node:util';
import { codexAdapter } from '@agentmonitors/core';
import { z } from 'zod';

/** A transient process observation; argument values must never be persisted. @internal */
export interface ICodexProcess {
  readonly executable: string;
  readonly argv: readonly string[];
}

/** Parent identity is used only while walking the hook's own ancestry. @internal */
export interface ICodexParent extends ICodexProcess {
  readonly parent: number;
}

/** Process inspection is injectable and returns undefined when evidence is unavailable. @internal */
export type CodexParentReader = (
  pid: number,
) => Promise<ICodexParent | undefined>;

const execFileAsync = promisify(execFile);
const UNKNOWN: ICodexHostObservation = { kind: 'unknown', flags: [] };

/** Locate a subcommand without treating option values or prompt text as commands. */
function isAppServer(argv: readonly string[]): boolean {
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index];
    if (!arg || arg === '--') return false;
    if (arg === 'app-server') return true;
    if (
      [
        '-c',
        '--config',
        '--enable',
        '--disable',
        '-m',
        '--model',
        '-C',
        '--cd',
        '-p',
        '--profile',
        '-a',
        '--ask-for-approval',
        '-i',
        '--image',
        '-s',
        '--sandbox',
        '--local-provider',
        '--add-dir',
        '--remote',
      ].includes(arg)
    ) {
      index++;
      continue;
    }
    if (arg.startsWith('-')) continue;
    return false;
  }
  return false;
}

/** Walk only the hook's shell and host; a Desktop server may have a Desktop parent. @internal */
export async function observeCodexHost(
  parent: number,
  read: CodexParentReader = readCodexParent,
): Promise<ICodexHostObservation> {
  try {
    const ancestry: ICodexParent[] = [];
    let pid = parent;
    for (let depth = 0; depth < 5 && pid > 1; depth++) {
      const entry = await read(pid);
      if (!entry || entry.parent === pid) return UNKNOWN;
      ancestry.push(entry);
      const name = path.basename(entry.executable).toLowerCase();
      if (/^codex(?:$|[-.])/.test(name)) {
        if (
          isAppServer(entry.argv) &&
          !entry.argv.includes('--managed-daemon')
        ) {
          let parentPid = entry.parent;
          for (let remaining = 0; remaining < 3 && parentPid > 1; remaining++) {
            const ancestor = await read(parentPid);
            if (!ancestor || ancestor.parent === parentPid) break;
            ancestry.push(ancestor);
            const ancestorName = path
              .basename(ancestor.executable)
              .toLowerCase();
            if (
              ancestorName === 'chatgpt' ||
              !ancestorName.includes('chatgpt helper')
            )
              break;
            parentPid = ancestor.parent;
          }
        }
        return classifyCodexAncestry(ancestry);
      }
      if (!['sh', 'bash', 'zsh', 'dash', 'fish'].includes(name)) return UNKNOWN;
      pid = entry.parent;
    }
  } catch {
    // Permission failures and process exit mean there is no reliable evidence.
  }
  return UNKNOWN;
}

/** Read only the selected process and return no evidence on unsupported platforms. */
async function readCodexParent(pid: number): Promise<ICodexParent | undefined> {
  if (
    (process.platform !== 'darwin' && process.platform !== 'linux') ||
    !Number.isSafeInteger(pid) ||
    pid <= 1
  )
    return undefined;
  const { stdout } = await execFileAsync(
    '/bin/ps',
    ['-p', String(pid), '-o', 'ppid=', '-o', 'comm='],
    { timeout: 250, maxBuffer: 4096 },
  );
  const match = /^\s*(\d+)\s+([^\n]+?)\s*$/.exec(stdout);
  if (!match?.[1] || !match[2]) return undefined;
  const executable = match[2];
  const name = path.basename(executable).toLowerCase();
  if (!/^codex(?:$|[-.])/.test(name))
    return { parent: Number(match[1]), executable, argv: [] };
  const argv =
    process.platform === 'linux'
      ? await readLinuxArgv(pid)
      : await readDarwinArgv(pid);
  if (!argv) return undefined;
  return { parent: Number(match[1]), executable, argv };
}

/** Linux separates arguments with NUL, retaining boundaries that text-mode ps loses. */
async function readLinuxArgv(pid: number): Promise<string[] | undefined> {
  const handle = await open(`/proc/${String(pid)}/cmdline`, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024 + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        size,
        buffer.length - size,
        null,
      );
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size === 0 || size === buffer.length || buffer[size - 1] !== 0)
      return undefined;
    return buffer.toString('utf8', 0, size - 1).split('\0');
  } finally {
    await handle.close();
  }
}

/** The helper returns argv only; kernel environment bytes never enter its output. */
async function readDarwinArgv(pid: number): Promise<string[] | undefined> {
  const script = String.raw`
ObjC.import('Foundation');
ObjC.bindFunction('sysctl', ['int', ['void *', 'unsigned int', 'void *', 'void *', 'void *', 'unsigned long']]);
var mib = $.NSMutableData.dataWithLength(12), size = $.NSMutableData.dataWithLength(8), out = $.NSMutableData.dataWithLength(1048576);
function put(p, at, n, width) { for (var i=0;i<width;i++) { p[at+i]=n%256; n=Math.floor(n/256); } }
function get(p, width) { var n=0; for(var i=width-1;i>=0;i--) n=n*256+p[i]; return n; }
put(mib.mutableBytes,0,1,4); put(mib.mutableBytes,4,49,4); put(mib.mutableBytes,8,${String(pid)},4); put(size.mutableBytes,0,1048576,8);
if ($.sysctl(mib.mutableBytes,3,out.mutableBytes,size.mutableBytes,null,0)!==0) throw Error('unavailable');
var length=get(size.bytes,8); if(length<5 || length>1048576) throw Error('invalid');
var p=out.bytes, argc=get(p,4), i=4; if(argc<1 || argc>4096) throw Error('argc');
while(i<length && p[i]!==0) i++; if(i===length) throw Error('path'); i++;
var pad=(8-((i-4)%8))%8; while(pad-- > 0) { if(i>=length || p[i++]!==0) throw Error('padding'); }
var result=[];
for(var a=0;a<argc;a++) { var encoded=''; while(i<length && p[i]!==0) { encoded += '%' + ('0'+p[i++].toString(16)).slice(-2); } if(i>=length || !encoded) throw Error('argv'); i++; result.push(decodeURIComponent(encoded)); }
JSON.stringify(result);`;
  const { stdout } = await execFileAsync(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', script],
    { timeout: 1000, maxBuffer: 1024 * 1024 },
  );
  const result: unknown = JSON.parse(stdout);
  return Array.isArray(result) &&
    result.every((value: unknown) => typeof value === 'string')
    ? result
    : undefined;
}

/** The durable, privacy-limited portion of a host observation. @internal */
export interface ICodexHostObservation {
  readonly kind: 'daemon' | 'tui' | 'desktop' | 'unknown';
  readonly flags: readonly string[];
}

/** The mode is independent of the transport's delivery verdict. @internal */
export interface ICodexHostMode {
  readonly mode: 'shared-daemon' | 'embedded' | 'unknown';
  readonly cause?: string;
  readonly fix?: string;
}

const flags = [
  '-c',
  '--config',
  '--no-daemon',
  '--strict-config',
  '--enable',
  '--disable',
  '--search',
  '--dangerously-bypass-hook-trust',
] as const;

/** On-disk observations exclude process identifiers, arguments, and executable paths. */
const observationSchema = z.strictObject({
  kind: z.enum(['daemon', 'tui', 'desktop', 'unknown']),
  flags: z.array(z.enum(flags)),
});

/** The observation shares the adapter's session identity namespace. @internal */
export function hostObservationPath(
  workspace: string,
  hostSessionId: string,
): string {
  return path.join(
    path.dirname(
      codexAdapter.defaultHookStatePath({
        workspacePath: workspace,
        hostSessionId,
      }),
    ),
    'host-mode.json',
  );
}

/** Read only validated, privacy-limited evidence. @internal */
export function readHostObservation(
  workspace: string,
  hostSessionId: string,
): (ICodexHostObservation & { startedAt: number }) | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(hostObservationPath(workspace, hostSessionId), 'r');
    const startedAt = fstatSync(fd).mtimeMs;
    const value: unknown = JSON.parse(readFileSync(fd, 'utf8'));
    const result = observationSchema.safeParse(value);
    return result.success && startedAt > 0
      ? { ...result.data, startedAt }
      : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Caller serializes lifecycle changes; older observations cannot replace newer ones. @internal */
export function writeHostObservation(
  workspace: string,
  hostSessionId: string,
  startedAt: number,
  observation: ICodexHostObservation,
): void {
  const value = observationSchema.parse({
    kind: observation.kind,
    flags: observation.flags,
  });
  const target = hostObservationPath(workspace, hostSessionId);
  const previous = readHostObservation(workspace, hostSessionId);
  if (previous && previous.startedAt > startedAt) return;
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value), {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
    // The timestamp orders lifecycle events without adding process data to the record.
    utimesSync(temporary, startedAt / 1000, startedAt / 1000);
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Reduce inspected ancestry to an allowlist before it can be stored. @internal */
export function classifyCodexAncestry(
  ancestry: readonly ICodexProcess[],
): ICodexHostObservation {
  for (const [index, process] of ancestry.entries()) {
    const executable = path.basename(process.executable).toLowerCase();
    if (!/^codex(?:$|[-.])/.test(executable)) continue;
    const argv = process.argv.slice(1);
    if (isAppServer(process.argv)) {
      if (argv.includes('--managed-daemon'))
        return { kind: 'daemon', flags: [] };
      if (
        ancestry
          .slice(index + 1)
          .some(
            (ancestor) =>
              path.basename(ancestor.executable).toLowerCase() === 'chatgpt',
          )
      )
        return { kind: 'desktop', flags: [] };
      return { kind: 'unknown', flags: [] };
    }
    const found: string[] = [];
    let sessionCommand = false;
    let positionalSeen = false;
    for (let index = 0; index < argv.length; index++) {
      const arg = argv[index];
      if (arg === undefined || arg === '--') break;
      const flag = flags.find(
        (candidate) =>
          arg === candidate ||
          (candidate.startsWith('--') && arg.startsWith(`${candidate}=`)) ||
          (candidate === '-c' && arg.startsWith('-c') && arg.length > 2),
      );
      if (flag && !found.includes(flag)) found.push(flag);
      const takesValue = [
        '-c',
        '--config',
        '--enable',
        '--disable',
        '-m',
        '--model',
        '-C',
        '--cd',
        '-p',
        '--profile',
        '-a',
        '--ask-for-approval',
        '-i',
        '--image',
        '-s',
        '--sandbox',
        '--local-provider',
        '--add-dir',
        '--remote',
      ].includes(arg);
      if (takesValue) index++;
      else if (
        ['resume', 'fork', 'agents'].includes(arg) &&
        !sessionCommand &&
        !positionalSeen
      )
        sessionCommand = true;
      else if (sessionCommand && !arg.startsWith('-') && !positionalSeen)
        positionalSeen = true;
      else if (
        !flag &&
        ![
          '--full-auto',
          '--oss',
          '--yolo',
          '--skip-git-repo-check',
          '--no-alt-screen',
          'resume',
          '--last',
          '--all',
          '--include-non-interactive',
          '--worktree',
          '--approve-for-me',
          '--not-so-yolo',
          '--dangerously-bypass-approvals-and-sandbox',
          '--strict-config',
        ].includes(arg) &&
        ![
          '--ask-for-approval=',
          '--image=',
          '--sandbox=',
          '--local-provider=',
          '--add-dir=',
          '--remote=',
          '--model=',
          '--cd=',
          '--profile=',
        ].some((prefix) => arg.startsWith(prefix)) &&
        !/^-[maCpsi].+/.test(arg)
      )
        break;
    }
    return { kind: 'tui', flags: found };
  }
  return { kind: 'unknown', flags: [] };
}

/** Do not contradict the live route when the missing-thread evidence is absent. @internal */
export function hostModeForRoute(
  observation: ICodexHostObservation,
  reason?: string,
): ICodexHostMode {
  if (observation.kind === 'daemon') return { mode: 'shared-daemon' };
  if (
    (observation.kind === 'tui' || observation.kind === 'desktop') &&
    reason ===
      'The hook session ID was not listed on the shared control socket.'
  ) {
    const cause =
      observation.kind === 'desktop'
        ? 'Desktop'
        : observation.flags.length
          ? observation.flags.join(', ')
          : 'Embedded TUI';
    return {
      mode: 'embedded',
      cause,
      fix:
        observation.kind === 'desktop'
          ? 'Open a CLI session with codex without override flags, or use codex --remote unix://.'
          : 'Start codex without override flags, or use codex --remote unix://.',
    };
  }
  if (observation.flags.includes('--dangerously-bypass-hook-trust'))
    return {
      mode: 'unknown',
      cause:
        'Hook trust bypass is enabled; remove --dangerously-bypass-hook-trust.',
      fix: 'Remove --dangerously-bypass-hook-trust and approve the workspace hooks in Codex.',
    };
  if (observation.kind === 'tui' && observation.flags.length > 0)
    return {
      mode: 'unknown',
      cause: `Observed launch flags: ${observation.flags.join(', ')}; they may prevent shared-daemon attachment.`,
      fix: 'Start codex without override flags, or use codex --remote unix://.',
    };
  return { mode: 'unknown' };
}
