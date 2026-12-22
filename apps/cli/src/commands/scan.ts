import { Command, Option } from 'commander';
import {
  monitorKeyWarnings,
  scanMonitors,
  SourceRegistry,
} from '@agentmonitors/core';
import { registerCoreSources } from '../sources.js';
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

    const result = await scanMonitors(dir);

    // Make the exit code meaningful for `scan && next-step` scripts (issue #420
    // P4): non-zero ONLY for a genuine scan problem — a file that failed to
    // parse or a duplicate monitor id. A clean scan (any number of valid
    // monitors, or none) exits 0, regardless of output format. Missing/invalid
    // scan directories are already handled above by `requireDirectory`.
    if (result.errors.length > 0 || result.duplicateIds.length > 0) {
      process.exitCode = 1;
    }

    const registry = new SourceRegistry();
    registerCoreSources(registry);
    const warnings = result.monitors.flatMap(({ monitor }) =>
      monitorKeyWarnings(
        monitor,
        registry.get(monitor.frontmatter.watch.type),
      ).map((warning) => ({ id: monitor.id, warning })),
    );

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
        errors: result.errors.map((e) => ({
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

    if (result.monitors.length === 0 && result.errors.length === 0) {
      console.log('No monitors found.');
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

    if (warnings.length > 0) {
      console.log(`\nWarnings: ${String(warnings.length)}`);
      for (const w of warnings) {
        console.log(`  ${w.id}: ${w.warning}`);
      }
    }

    if (result.errors.length > 0) {
      console.log(`\n${String(result.errors.length)} file(s) failed to parse.`);
    }

    if (result.duplicateIds.length > 0) {
      console.log(
        `\nDuplicate monitor id(s) — ids must be unique within a tree:`,
      );
      for (const dup of result.duplicateIds) {
        console.log(`  ${dup.id}: ${dup.filePaths.join(', ')}`);
      }
    }
  });
