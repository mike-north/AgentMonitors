/** Diagnose installed Codex workspace hooks using only the selected home's config.toml. */
import { lstatSync, statSync, readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { parseTOML } from 'confbox/toml';
import {
  equivalentCodexHook,
  parseCodexHooks,
  validateCodexHooks,
} from './codex-hooks-file.js';
import { linkedCodexRoot, nearestCodexRoot } from './codex-project-root.js';
import { CODEX_HOOK_COMMANDS } from './commands/codex-install.js';
import { readLocalState } from './local-state.js';
import { assertWorkspaceCodexDirectory } from './codex-workspace-path.js';
import {
  CODEX_HOOK_ACTIONS,
  inspectCodexHookCommand,
  isOwnedCodexHook,
} from './codex-hook-command.js';

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** Keep parser diagnostics useful without exposing JSON source excerpts. */
function jsonErrorLocation(error: SyntaxError, raw: string): string {
  const location = / at position (\d+) \(line (\d+) column (\d+)\)$/.exec(
    error.message,
  );
  if (location?.[2] && location[3])
    return `line ${location[2]}, column ${location[3]}`;
  const position = / at position (\d+)$/.exec(error.message);
  if (position?.[1]) return `offset ${position[1]}`;
  if (error.message === 'Unexpected end of JSON input')
    return `offset ${String(raw.length)}`;
  const token = /^Unexpected token '([^']+)'/.exec(error.message)?.[1];
  if (token?.length === 1) {
    const offset = raw.indexOf(token);
    if (
      offset >= 0 &&
      (raw.slice(0, offset).trim() === '' || raw.lastIndexOf(token) === offset)
    )
      return `offset ${String(offset)}`;
  }
  return 'location unavailable';
}

/** Restrict diagnosis to the exact installation groups whose hash is understood. */
function installedGroups(value: unknown): {
  event: string;
  command: string;
  group: number;
  handler: number;
  matcher?: string;
}[] {
  if (
    !value ||
    typeof value !== 'object' ||
    !('hooks' in value) ||
    !value.hooks ||
    typeof value.hooks !== 'object'
  )
    return [];
  const events = value.hooks as Record<string, unknown>;
  return Object.keys(CODEX_HOOK_ACTIONS).flatMap((event) => {
    const groups = events[event];
    if (!Array.isArray(groups)) return [];
    return groups.flatMap((group: unknown, groupIndex: number) => {
      if (!group || typeof group !== 'object') return [];
      const record = group as Record<string, unknown>;
      if (!Array.isArray(record['hooks'])) return [];
      return record['hooks'].flatMap(
        (handler: unknown, handlerIndex: number) => {
          if (!handler || typeof handler !== 'object') return [];
          const entry = handler as Record<string, unknown>;
          const command = entry['command'];
          if (typeof command !== 'string') return [];
          if (!isOwnedCodexHook(command, event)) return [];
          if (!equivalentCodexHook(event, command, record, entry)) return [];
          return [
            {
              event,
              command,
              group: groupIndex,
              handler: handlerIndex,
              ...(typeof record['matcher'] === 'string' &&
              event !== 'UserPromptSubmit'
                ? { matcher: record['matcher'] }
                : {}),
            },
          ];
        },
      );
    });
  });
}

/** Match the pinned host's normalized singleton command identity. @internal */
export function trustedHash(entry: {
  event: string;
  command: string;
  matcher?: string;
}): string {
  const event = entry.event.replace(
    /[A-Z]/g,
    (letter, offset: number) => `${offset ? '_' : ''}${letter.toLowerCase()}`,
  );
  const identity = {
    event_name: event,
    hooks: [
      {
        async: false,
        command: entry.command,
        timeout: entry.event === 'SessionEnd' ? 1 : 600,
        type: 'command',
      },
    ],
    ...(entry.matcher === undefined ? {} : { matcher: entry.matcher }),
  };
  return `sha256:${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
}

/** A separate setup check does not determine the transport verdict. @internal */
export interface ICodexHookCheck {
  readonly name: string;
  readonly status: 'pass' | 'fail' | 'skip' | 'idle' | 'warn';
  readonly detail: string;
  readonly remediation?: string;
}

/** Classify setup without opening any other file beneath the Codex home. @internal */
export function checkCodexHooks(
  workspace: string,
  codexHome: string,
  read: (file: string) => string = (file) => readFileSync(file, 'utf8'),
  required = false,
  usedCodex = false,
): ICodexHookCheck {
  const name = 'codex-workspace-hooks';
  try {
    assertWorkspaceCodexDirectory(workspace, codexHome);
  } catch {
    return required
      ? {
          name,
          status: 'fail',
          detail:
            'The worktree or workspace .codex is outside the workspace or inside the Codex home.',
          remediation: 'Use a separate .codex directory inside this workspace.',
        }
      : {
          name,
          status: 'skip',
          detail:
            'No Codex setup confirmed; the .codex directory is outside the workspace or in the Codex home. Codex users: run `agentmonitors init --host codex` in a project with its own .codex directory.',
        };
  }
  const optedIn = readLocalState(workspace).enabled;
  let evidence = required;
  const invalidJson = (
    file: string,
    error: SyntaxError,
    raw: string,
  ): ICodexHookCheck => {
    const detail = `Codex cannot load invalid JSON in ${file}: SyntaxError (${jsonErrorLocation(error, raw)}).`;
    const fix = `Fix the JSON in ${file}, then run agentmonitors doctor.`;
    return evidence
      ? { name, status: 'fail', detail, remediation: fix }
      : { name, status: 'skip', detail: `${detail} ${fix}` };
  };
  // The selected source can establish setup evidence even when local JSON is invalid.
  let localSyntaxError:
    | { file: string; error: SyntaxError; raw: string }
    | undefined;
  let source = workspace;
  let cliInformation = '';
  const sourceDetail = (detail: string): string =>
    (source === workspace
      ? detail
      : `Codex loads hooks from the main checkout ${source}. ${detail}`) +
    cliInformation;
  const missing = (): ICodexHookCheck => {
    // A `.codex/` directory or an earlier Codex session is not proof that
    // hooks are required, so it warns rather than fails.
    if (!evidence && !usedCodex && !isDirectory(path.join(workspace, '.codex')))
      return {
        name,
        status: 'skip',
        detail: sourceDetail(
          'No AgentMon Codex workspace hooks found. Codex users: run `agentmonitors init --host codex`.',
        ),
      };
    return {
      name,
      status: evidence ? 'fail' : 'warn',
      detail: sourceDetail('AgentMon Codex workspace hooks are not installed.'),
      remediation: linked
        ? `Run agentmonitors init --host codex in the main checkout ${source}, create .codex in the worktree, and run agentmonitors init --enable-only in the worktree.`
        : 'Run agentmonitors init --host codex.',
    };
  };
  const repo = nearestCodexRoot(workspace, ['.git']);
  let linked = false;
  if (repo && lstatSync(path.join(repo, '.git')).isFile()) {
    const main = linkedCodexRoot(repo, codexHome);
    if (main) {
      linked = true;
      if (path.resolve(workspace) !== path.resolve(repo))
        return {
          name,
          status: 'idle',
          detail:
            'Nested linked-worktree hook layers are not supported by this diagnostic.',
          remediation: 'Run doctor from the worktree root.',
        };
      source = main;
    }
  }
  if (linked) {
    const localFile = path.join(workspace, '.codex', 'hooks.json');
    try {
      assertWorkspaceCodexDirectory(workspace, codexHome);
      if (!lstatSync(localFile).isSymbolicLink()) {
        let homePath = path.resolve(codexHome);
        try {
          homePath = realpathSync(codexHome);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        const localPath = realpathSync(localFile);
        const relative = path.relative(homePath, localPath);
        if (
          relative !== '' &&
          (relative === '..' ||
            relative.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relative))
        ) {
          const localRaw = read(localFile);
          try {
            const localHooks = parseCodexHooks(localRaw);
            evidence ||= installedGroups(localHooks).length > 0;
          } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            localSyntaxError = { file: localFile, error, raw: localRaw };
          }
        }
      }
    } catch {
      /* Unavailable local hooks are not setup evidence. */
    }
  }
  const file = path.join(source, '.codex', 'hooks.json');
  let hooks: unknown;
  let raw: string | undefined;
  try {
    assertWorkspaceCodexDirectory(source, codexHome);
    if (lstatSync(file).isSymbolicLink())
      throw new Error('Symlinked workspace hooks are not inspected');
    let homePath = path.resolve(codexHome);
    try {
      homePath = realpathSync(codexHome);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const relative = path.relative(homePath, realpathSync(file));
    if (
      relative === '' ||
      (!relative.startsWith(`..${path.sep}`) &&
        relative !== '..' &&
        !path.isAbsolute(relative))
    )
      throw new Error('Workspace hooks are inside the Codex home');
    raw = read(file);
    hooks = parseCodexHooks(raw);
    evidence ||= installedGroups(hooks).length > 0;
    validateCodexHooks(hooks);
  } catch (error) {
    if (localSyntaxError)
      return invalidJson(
        localSyntaxError.file,
        localSyntaxError.error,
        localSyntaxError.raw,
      );
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return missing();
    if (error instanceof SyntaxError && raw !== undefined)
      return invalidJson(file, error, raw);
    if (!evidence)
      return {
        name,
        status: 'skip',
        detail:
          'No AgentMon Codex setup evidence; workspace hooks could not be inspected.',
      };
    return {
      name,
      status: 'fail',
      detail: sourceDetail('Codex workspace hooks cannot be read.'),
      remediation: linked
        ? `Repair .codex/hooks.json in the main checkout ${source}, then run agentmonitors init --host codex there and agentmonitors init --enable-only in the worktree.`
        : 'Repair .codex/hooks.json, then run agentmonitors init --host codex.',
    };
  }
  if (localSyntaxError)
    return invalidJson(
      localSyntaxError.file,
      localSyntaxError.error,
      localSyntaxError.raw,
    );
  const installed = installedGroups(hooks);
  if (installed.length === 0) return missing();
  for (const hook of installed) {
    const diagnosis = inspectCodexHookCommand(hook.command, codexHome);
    const problems = {
      legacy:
        'A legacy Codex hook resolves agentmonitors through the host PATH.',
      node: 'The Node binary for a Codex hook is missing or not executable.',
      entry: 'The CLI entry for a Codex hook is missing or unreadable.',
      package: 'The Codex hook entry does not belong to @agentmonitors/cli.',
      version:
        'The Codex hook CLI is older than the first release with --host codex or has an unrecognized version.',
      backslash:
        'A Codex hook path contains a backslash and cannot be interpreted consistently by supported shells.',
    };
    if (diagnosis.kind in problems)
      return {
        name,
        status: 'fail',
        detail: sourceDetail(problems[diagnosis.kind as keyof typeof problems]),
        remediation: linked
          ? `Run agentmonitors init --host codex from the CLI installation you want in the main checkout ${source}, then run agentmonitors init --enable-only in the worktree.`
          : 'Run agentmonitors init --host codex from the CLI installation you want hooks to use.',
      };
    if (diagnosis.kind === 'different')
      cliInformation =
        ' The hooks use a different CLI installation than this doctor.';
  }
  if (linked) {
    try {
      assertWorkspaceCodexDirectory(workspace, codexHome);
    } catch {
      return {
        name,
        status: 'fail',
        detail: sourceDetail(
          'The worktree .codex is outside the workspace or inside the Codex home.',
        ),
        remediation:
          'Use a separate worktree .codex directory inside the workspace.',
      };
    }
    try {
      if (!statSync(path.join(workspace, '.codex')).isDirectory())
        throw new Error('Missing worktree layer');
    } catch {
      return {
        name,
        status: 'fail',
        detail: sourceDetail(
          'The worktree .codex directory is missing, so Codex skips its project layer.',
        ),
        remediation: 'Create .codex in the worktree.',
      };
    }
    try {
      if (
        realpathSync(path.join(workspace, '.codex')) === realpathSync(codexHome)
      )
        return {
          name,
          status: 'fail',
          detail: sourceDetail(
            'The worktree .codex resolves to the Codex home, so Codex skips its project layer.',
          ),
          remediation: 'Use a separate worktree .codex directory.',
        };
    } catch {
      /* A missing Codex home cannot identify an existing worktree layer. */
    }
  }
  if (!optedIn)
    return {
      name,
      status: 'fail',
      detail: sourceDetail(
        linked
          ? 'Monitoring is not enabled in the worktree.'
          : 'Monitoring is not enabled in this workspace.',
      ),
      remediation: linked
        ? 'Run agentmonitors init --enable-only in the worktree.'
        : 'Run agentmonitors init --enable-only in this workspace.',
    };
  let config: unknown;
  try {
    const configFile = path.join(codexHome, 'config.toml');
    if (lstatSync(configFile).isSymbolicLink())
      throw new Error('Symlinked Codex config is not inspected');
    config = parseTOML(read(configFile));
  } catch {
    return {
      name,
      status: 'fail',
      detail: sourceDetail(
        'Codex folder trust could not be confirmed from config.toml.',
      ),
      remediation:
        'Accept the folder-trust prompt in the Codex TUI for this workspace.',
    };
  }
  if (!config || typeof config !== 'object')
    return {
      name,
      status: 'fail',
      detail: sourceDetail('Codex configuration is invalid.'),
      remediation: 'Repair config.toml and accept the folder-trust prompt.',
    };
  const root = config as Record<string, unknown>;
  const projects = root['projects'];
  const projectMap =
    projects && typeof projects === 'object'
      ? (projects as Record<string, unknown>)
      : {};
  const configuredMarkers = root['project_root_markers'];
  const markers =
    configuredMarkers === undefined
      ? ['.git']
      : Array.isArray(configuredMarkers) &&
          configuredMarkers.every((item: unknown) => typeof item === 'string')
        ? configuredMarkers
        : [];
  const projectRoot = nearestCodexRoot(workspace, markers);
  const repoRoot = nearestCodexRoot(workspace, ['.git']);
  const lookupKeys = (candidate: string | undefined): string[] => {
    if (!candidate) return [];
    try {
      return [realpathSync(candidate), candidate];
    } catch {
      return [candidate];
    }
  };
  const keys = [workspace, projectRoot, repoRoot].flatMap(lookupKeys);
  const foldAscii = (value: string): string =>
    value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  const decisionForKey = (key: string): unknown => {
    const normalized = process.platform === 'win32' ? foldAscii(key) : key;
    const hasDecision = (value: unknown): boolean =>
      !!value &&
      typeof value === 'object' &&
      ['trusted', 'untrusted'].includes(
        String((value as Record<string, unknown>)['trust_level']),
      );
    if (
      Object.hasOwn(projectMap, normalized) &&
      hasDecision(projectMap[normalized])
    )
      return projectMap[normalized];
    if (process.platform !== 'win32') return undefined;
    const matching = Object.keys(projectMap)
      .filter(
        (candidate) =>
          foldAscii(candidate) === normalized &&
          hasDecision(projectMap[candidate]),
      )
      .sort()[0];
    return matching === undefined ? undefined : projectMap[matching];
  };
  let project = keys.map(decisionForKey).find((value) => value !== undefined);
  if (!project && repoRoot) {
    try {
      if (
        lstatSync(path.join(repoRoot, '.git')).isFile() &&
        Object.keys(projectMap).length > 0
      ) {
        const commonRoot = linkedCodexRoot(repoRoot, codexHome);
        project = lookupKeys(commonRoot)
          .map(decisionForKey)
          .find((value) => value !== undefined);
      }
    } catch {
      /* Missing repository metadata leaves the workspace decision authoritative. */
    }
  }
  if (
    !project ||
    typeof project !== 'object' ||
    (project as Record<string, unknown>)['trust_level'] !== 'trusted'
  )
    return {
      name,
      status: 'fail',
      detail: sourceDetail(
        'Codex folder trust is not recorded for this workspace.',
      ),
      remediation:
        'Accept the folder-trust prompt in the Codex TUI for this workspace.',
    };
  const unconfirmed = (): ICodexHookCheck => ({
    name,
    status: 'idle',
    detail: sourceDetail(
      'Codex hooks feature enablement is unconfirmed because a project config layer could not be resolved.',
    ),
    remediation: 'Inspect the trusted project configuration in Codex.',
  });
  const featureResult = (): ICodexHookCheck | undefined => {
    let projectConfig: unknown = {};
    try {
      assertWorkspaceCodexDirectory(workspace, codexHome);
      if (
        projectRoot &&
        path.resolve(projectRoot) !== path.resolve(workspace)
      ) {
        let parent = path.dirname(path.resolve(workspace));
        for (;;) {
          try {
            lstatSync(path.join(parent, '.codex', 'config.toml'));
            return unconfirmed();
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
              return unconfirmed();
          }
          if (
            parent === path.resolve(projectRoot) ||
            path.dirname(parent) === parent
          )
            break;
          parent = path.dirname(parent);
        }
      }
      const configFile = path.join(workspace, '.codex', 'config.toml');
      try {
        if (lstatSync(configFile).isSymbolicLink()) return unconfirmed();
        projectConfig = parseTOML(read(configFile));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          return unconfirmed();
      }
    } catch {
      return unconfirmed();
    }
    if (
      !projectConfig ||
      typeof projectConfig !== 'object' ||
      Array.isArray(projectConfig)
    )
      return unconfirmed();
    const userFeatures = root['features'];
    const projectFeatures = (projectConfig as Record<string, unknown>)[
      'features'
    ];
    if (
      (userFeatures !== undefined &&
        (!userFeatures ||
          typeof userFeatures !== 'object' ||
          Array.isArray(userFeatures))) ||
      (projectFeatures !== undefined &&
        (!projectFeatures ||
          typeof projectFeatures !== 'object' ||
          Array.isArray(projectFeatures)))
    )
      return unconfirmed();
    const features = {
      ...(userFeatures as Record<string, unknown> | undefined),
      ...(projectFeatures as Record<string, unknown> | undefined),
    };
    if (
      ['hooks', 'codex_hooks'].some(
        (key) =>
          features[key] !== undefined && typeof features[key] !== 'boolean',
      )
    )
      return unconfirmed();
    if ((features['hooks'] ?? features['codex_hooks']) === false)
      return {
        name,
        status: 'fail',
        detail: sourceDetail(
          'The Codex hooks feature is disabled in the inspected user and workspace configuration files; a launch profile can override this setting.',
        ),
        remediation: 'Enable the hooks feature in Codex configuration.',
      };
    return undefined;
  };
  const feature = featureResult();
  if (feature?.status === 'fail') return feature;
  const uncertainty =
    feature?.status === 'idle'
      ? ' Codex hooks feature enablement is unconfirmed because a project config layer could not be resolved.'
      : '';
  const uncertaintyAdvice =
    feature?.status === 'idle'
      ? ' Inspect the trusted project configuration in Codex.'
      : '';
  if (
    new Set(installed.map((entry) => entry.event)).size !==
    Object.keys(CODEX_HOOK_COMMANDS).length
  )
    return {
      name,
      status: 'fail',
      detail: sourceDetail(
        `AgentMon Codex workspace hooks are incomplete.${uncertainty}`,
      ),
      remediation:
        (linked
          ? `Run agentmonitors init --host codex in the main checkout ${source}, then run agentmonitors init --enable-only in the worktree.`
          : 'Run agentmonitors init --host codex.') + uncertaintyAdvice,
    };
  const hookConfig = root['hooks'];
  const states =
    hookConfig && typeof hookConfig === 'object'
      ? (hookConfig as Record<string, unknown>)['state']
      : undefined;
  const stateMap =
    states && typeof states === 'object'
      ? (states as Record<string, unknown>)
      : {};
  for (const entry of installed) {
    const label = entry.event.replace(
      /[A-Z]/g,
      (letter, offset: number) => `${offset ? '_' : ''}${letter.toLowerCase()}`,
    );
    const key = `${file}:${label}:${String(entry.group)}:${String(entry.handler)}`;
    const state = stateMap[key];
    if (
      !state ||
      typeof state !== 'object' ||
      (state as Record<string, unknown>)['enabled'] === false ||
      (state as Record<string, unknown>)['trusted_hash'] !== trustedHash(entry)
    )
      return {
        name,
        status: 'fail',
        detail: sourceDetail(
          `An installed Codex hook is disabled or lacks current trust approval in the inspected ${path.join(codexHome, 'config.toml')}; a launch profile can supply or override hook state.${uncertainty}`,
        ),
        remediation: `Review and approve the workspace hooks in the Codex TUI.${uncertaintyAdvice}`,
      };
  }
  if (feature) return feature;
  return {
    name,
    status: 'pass',
    detail: sourceDetail('Codex workspace hooks and trust are recorded.'),
  };
}
