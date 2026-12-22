import { Command, Option } from 'commander';
import {
  noteIfMonitoringDisabled,
  workspaceForMonitorsPath,
} from '../enable-notice.js';
import { checkMonitors, collectMonitorWarnings } from '../monitor-check.js';
import { requireDirectory } from '../validation.js';
import { renderToon, resolveFormat } from '../toon-format.js';

export const scanCommand = new Command('scan')
  .description('Find and summarize all MONITOR.md files')
  .argument('[dir]', 'Directory to scan', '.claude/monitors')
  .addOption(
    new Option('--format <format>', 'Output format')
      .choices(['toon', 'json', 'text'])

      .default(undefined, 'auto (toon for agents, text for humans)'),
  )
  .action(async (dir: string, options: { format: string | undefined }) => {
    const format = resolveFormat(options.format);
    if (!requireDirectory(dir, format === 'json')) return;

    const result = await checkMonitors(dir);
    const errors = [...result.parseErrors, ...result.scopeErrors];
    const workspace = workspaceForMonitorsPath(dir);
    const warnings = await collectMonitorWarnings(result, workspace);
    noteIfMonitoringDisabled(workspace);

    // Make the exit code meaningful for `scan && next-step` scripts (issue #420
    // P4): non-zero ONLY for a genuine problem — anything `validate` rejects. A
    // clean scan (any number of valid monitors, or none) exits 0, regardless of
    // output format. Missing/invalid scan directories are already handled above
    // by `requireDirectory`.
    if (errors.length > 0 || result.duplicateIds.length > 0) {
      process.exitCode = 1;
    }

    if (format === 'json' || format === 'toon') {
      const output = {
        monitors: result.monitors.map((m) => ({
          id: m.monitor.id,
          name: m.monitor.displayName,
          source: m.monitor.frontmatter.watch.type,
          urgency: m.monitor.frontmatter.urgency,
          tags: m.monitor.frontmatter.tags ?? [],
          notify: m.monitor.frontmatter.notify ?? null,
        })),
        errors: errors.map((e) => ({
          filePath: e.filePath,
          error: e.error,
        })),
        duplicateIds: result.duplicateIds,
        warnings,
      };
      if (format === 'json') {
        console.log(JSON.stringify(output, null, 2));
      } else {
        console.log(renderToon(output));
      }
      return;
    }

    const printWarnings = (): void => {
      if (warnings.length === 0) return;
      console.log('\nWarnings:');
      for (const w of warnings) {
        console.log(`  ${w.id}: ${w.warning}`);
      }
    };

    if (result.monitors.length === 0 && errors.length === 0) {
      console.log('No monitors found.');
      printWarnings();
      return;
    }

    console.log('Monitors found:\n');
    console.log(
      ['ID'.padEnd(30), 'Name'.padEnd(40), 'Source'.padEnd(20), 'Urgency'].join(
        '  ',
      ),
    );
    console.log('-'.repeat(100));

    for (const m of result.monitors) {
      const { id, frontmatter } = m.monitor;
      console.log(
        [
          id.padEnd(30),
          m.monitor.displayName.padEnd(40),
          frontmatter.watch.type.padEnd(20),
          frontmatter.urgency,
        ].join('  '),
      );
    }

    if (errors.length > 0) {
      console.log(`\n${String(errors.length)} file(s) failed validation:`);
      for (const e of errors) {
        console.log(`  ${e.filePath}: ${e.error}`);
      }
    }

    if (result.duplicateIds.length > 0) {
      console.log(
        `\nDuplicate monitor id(s) — ids must be unique within a tree:`,
      );
      for (const dup of result.duplicateIds) {
        console.log(`  ${dup.id}: ${dup.filePaths.join(', ')}`);
      }
    }

    printWarnings();
  });
