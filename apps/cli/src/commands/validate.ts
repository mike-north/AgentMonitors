import { Command, Option } from 'commander';
import {
  checkMonitors,
  findZeroMatchGlobMonitors,
  monitorIdFromPath,
  oldSourceScopeShapeHint,
  ZERO_MATCH_GLOB_WARNING,
} from '../monitor-check.js';
import {
  noteIfMonitoringDisabled,
  workspaceForMonitorsPath,
} from '../enable-notice.js';
import { requireDirectory } from '../validation.js';
import {
  COMMAND_POLL_SCAFFOLD_WARNING,
  isUntouchedCommandPollDefault,
} from './scaffold-defaults.js';
import { commandPollArgvWarning } from './command-argv-warning.js';

export const validateCommand = new Command('validate')
  .description('Validate MONITOR.md files in a directory')
  .argument('[path]', 'Path to monitors directory', '.claude/monitors')
  .addOption(
    new Option('--format <format>', 'Output format')
      .choices(['text', 'json'])
      .default('text'),
  )
  .action(async (monitorPath: string, options: { format: string }) => {
    if (!requireDirectory(monitorPath, options.format === 'json')) return;

    const workspace = workspaceForMonitorsPath(monitorPath);
    const result = await checkMonitors(monitorPath);
    const validMonitors = result.monitors;

    // Soft warnings: advisory notes on a *valid* monitor (they never mark it
    // invalid or change the exit code).
    const warnings = [...result.warnings];
    for (const m of validMonitors) {
      // A command-poll scaffold whose `command:` is still the untouched `init`
      // default watches the wrong thing for any intent other than upstream-tip
      // polling (issue #388).
      if (
        m.monitor.frontmatter.watch.type === 'command-poll' &&
        isUntouchedCommandPollDefault(m.monitor.frontmatter.watch['command'])
      ) {
        warnings.push({
          id: m.monitor.id,
          warning: COMMAND_POLL_SCAFFOLD_WARNING,
        });
      }
      const { notify } = m.monitor.frontmatter;
      if (notify?.strategy === 'throttle') {
        warnings.push({
          id: m.monitor.id,
          warning: `notify.strategy throttle discards changes observed during the ${notify['suppress-for']} cooldown; they are never delivered later. Use debounce or rollup to keep them; if only the first change matters, this warning is safe to ignore.`,
        });
      }
      const argvWarning =
        m.monitor.frontmatter.watch.type === 'command-poll'
          ? commandPollArgvWarning(m.monitor.frontmatter.watch['command'])
          : undefined;
      if (argvWarning) {
        warnings.push({ id: m.monitor.id, warning: argvWarning });
      }
    }
    // User-level monitors have no one project to resolve globs against.
    const zeroMatchIds =
      workspace === undefined
        ? []
        : await findZeroMatchGlobMonitors(validMonitors, workspace);
    for (const id of zeroMatchIds) {
      warnings.push({ id, warning: ZERO_MATCH_GLOB_WARNING });
    }

    // Duplicate folder-derived ids are a tree-level correctness error (SP2),
    // independent of whether each file parses.
    const duplicateErrors = result.duplicateIds.map((dup) => ({
      filePath: dup.filePaths.join(', '),
      error: `Duplicate monitor id "${dup.id}" -- ids are derived from folder names and must be unique within a tree`,
    }));

    // `file` is absent only for duplicate ids, already labelled by their paths.
    const allErrors: { filePath: string; file?: string; error: string }[] = [
      ...result.parseErrors.map((e) => ({
        // Use the monitor ID (derived from the folder/stem name) rather than the
        // full file path so error output is consistent with valid-monitor output,
        // which already uses the ID. Fall back to the file path if ID derivation
        // returns an empty/dot-prefixed string (e.g. an unusual path). The path
        // itself is reported separately as `file`.
        filePath: monitorIdFromPath(e.filePath) || e.filePath,
        file: e.filePath,
        // Admission failures already have their complete diagnostic. Migration
        // advice is optional and must never reopen rejected input.
        error: [
          e.error,
          e.code === 'INPUT_LIMIT_EXCEEDED'
            ? null
            : oldSourceScopeShapeHint(e.filePath),
        ]
          .filter(Boolean)
          .join('; '),
      })),
      ...result.scopeErrors.map((e) => ({
        filePath: e.id,
        file: e.filePath,
        error: e.error,
      })),
      ...duplicateErrors,
    ];

    if (options.format === 'json') {
      const output = {
        valid: validMonitors.length,
        invalid: allErrors.length,
        monitors: validMonitors.map((m) => ({
          id: m.monitor.id,
          name: m.monitor.displayName,
          source: m.monitor.frontmatter.watch.type,
        })),
        duplicateIds: result.duplicateIds,
        errors: allErrors,
        // Additive, non-fatal advisories (issue #388). Empty when none apply;
        // existing consumers that ignore unknown keys are unaffected.
        warnings,
      };
      console.log(JSON.stringify(output, null, 2));
    } else {
      if (validMonitors.length > 0) {
        console.log(`Valid monitors: ${String(validMonitors.length)}`);
        for (const m of validMonitors) {
          console.log(`  ${m.monitor.id}: ${m.monitor.displayName}`);
        }
      }

      if (allErrors.length > 0) {
        console.log(`\nInvalid monitors: ${String(allErrors.length)}`);
        for (const e of allErrors) {
          console.log(`  ${e.filePath}: ${e.error}`);
          if (e.file !== undefined) console.log(`    file: ${e.file}`);
        }
      }

      if (warnings.length > 0) {
        console.log(`\nWarnings: ${String(warnings.length)}`);
        for (const w of warnings) {
          console.log(`  ${w.id}: ${w.warning}`);
        }
      }

      if (validMonitors.length === 0 && allErrors.length === 0) {
        console.log('No monitors found.');
      }
    }

    if (allErrors.length > 0) {
      process.exitCode = 1;
    }
    noteIfMonitoringDisabled(workspace);
  });
