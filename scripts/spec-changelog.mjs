/**
 * Spec history is authored as one Markdown file per change, never as a shared append target.
 * Each file starts with `## YYYY-MM-DD — <full title>`; issue and section references are
 * retained in that title only when supplied by the author. The remaining bytes are the body.
 * Assembly sorts dates newest first, then filenames in ascending code-unit order. Migrated
 * names carry their original ordinal, preserving same-date order without a shared counter
 * for future contributions. Assembly concatenates the validated file bytes without interpreting
 * or rewriting Markdown. `pnpm specs:changelog` saves stdout to the ignored view
 * docs/specs/changelog/HISTORY.generated.md, beside its inputs so links retain their base.
 * That reserved generated file is never an entry. The tracked index is never rewritten.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { scanCodeLines } from './lib/spec-changelog-code.mjs';

/** Reserved local output; excluding it prevents generated history from consuming itself. */
const HISTORY_FILE = 'HISTORY.generated.md';

/** Fold labels conservatively so case, whitespace, and escaped punctuation cannot hide a match. */
function referenceKey(label) {
  return label
    .replace(/\n {0,3}>[ \t]?/gu, '\n')
    .replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/gu, '$1')
    .trim()
    .replace(/\s+/gu, ' ')
    .toLowerCase()
    .toUpperCase()
    .toLowerCase();
}

/** Mask matched code spans while retaining line boundaries and unmatched backticks as prose. */
function maskCodeSpans(text) {
  return text
    .split(/(\n[ \t]*\n)/u)
    .map((part) =>
      part.replace(/(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/gu, (match) =>
        match.replace(/[^\n]/gu, ' '),
      ),
    )
    .join('');
}

/** Reject old-branch insertions before reading entries, so they cannot disappear from history. */
function readEntries(root) {
  const specs = path.join(root, 'docs/specs');
  if (
    /^## \d{4}-\d{2}-\d{2}/m.test(
      readFileSync(path.join(specs, 'spec-changelog.md'), 'utf8'),
    )
  ) {
    throw new Error(
      'spec-changelog.md: dated headings belong in changelog/ entry files',
    );
  }
  const directory = path.join(specs, 'changelog');
  const identities = new Set();
  const referenceOwners = new Map();
  const entries = readdirSync(directory)
    .filter((name) => name !== HISTORY_FILE)
    .sort()
    .map((name) => {
      if (!name.endsWith('.md')) {
        throw new Error(`${name}: entry files must use .md`);
      }
      const text = readFileSync(path.join(directory, name), 'utf8');
      const rawHeading = text.split('\n')[0];
      // Interpret the line terminator without normalizing the recorded Markdown bytes.
      const heading = rawHeading.replace(/\r$/u, '');
      const date = /^## (\d{4}-\d{2}-\d{2})(?: |$)/u.exec(heading)?.[1];
      if (
        !date ||
        !Number.isFinite(Date.parse(date)) ||
        new Date(date).toISOString().slice(0, 10) !== date
      ) {
        throw new Error(`${name}: expected a valid YYYY-MM-DD date`);
      }
      const title = /^## \d{4}-\d{2}-\d{2} — (.*)$/u.exec(heading)?.[1];
      if (!title?.trim() || /^#+[ \t]*$/u.test(title.trim())) {
        throw new Error(
          `${name}: expected a nonempty title after the date and em dash`,
        );
      }
      const { lines, unclosedFence } = scanCodeLines(
        text.slice(rawHeading.length + 1),
      );
      if (unclosedFence) throw new Error(`${name}: unclosed code fence`);
      if (lines.some((line) => /^## /u.test(line))) {
        throw new Error(
          `${name}: only one second-level entry heading is allowed`,
        );
      }
      const prose = maskCodeSpans([heading, ...lines].join('\n'));
      // Reference definitions share one namespace when entries are assembled.
      for (const match of prose.matchAll(/(?=\[((?:\\.|[^\]\\[])+)\]:)/gu)) {
        const label = match[1];
        if (!label) continue;
        const key = referenceKey(label);
        const owner = referenceOwners.get(key);
        if (owner && owner !== name) {
          throw new Error(`${name}: reference label also defined in ${owner}`);
        }
        referenceOwners.set(key, name);
      }
      const identity = `${date}\n${title.trim()}`;
      if (identities.has(identity)) {
        throw new Error(`${name}: duplicate date and title`);
      }
      identities.add(identity);
      // A line boundary is required so the next file's heading cannot join a body line.
      if (!text.endsWith('\n')) {
        throw new Error(`${name}: entry must end with a newline`);
      }
      return { date, text, name, prose };
    })
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  // Treat every bracketed label as a possible reference, including ordinary prose and
  // inline link text. This intentionally errs on the side of rejecting ambiguity.
  for (const { name, prose } of entries) {
    for (const match of prose.matchAll(/(?=\[((?:\\.|[^\]\\[])+)\])/gu)) {
      const owner = referenceOwners.get(referenceKey(match[1]));
      if (owner && owner !== name) {
        throw new Error(`${name}: reference label is defined in ${owner}`);
      }
    }
  }
  return entries;
}

/** Both modes validate the complete input; assembly cannot silently omit an invalid entry. */
function main() {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || !['--check', '--assemble'].includes(mode)) {
    throw new Error(
      'Usage: node scripts/spec-changelog.mjs --check|--assemble',
    );
  }
  const entries = readEntries(process.cwd());
  if (mode === '--assemble') {
    process.stdout.write(entries.map((entry) => entry.text).join(''));
  } else {
    console.log(`Spec changelog: ${entries.length} valid entries`);
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
