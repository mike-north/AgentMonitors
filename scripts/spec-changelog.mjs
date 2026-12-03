/**
 * Specification history assembles independent Markdown entries by descending date and
 * ascending filename in code-unit order. The ignored view shares their directory and copies
 * their bytes.
 * Before writing it, verify that assembling the entries preserves their rendered boundaries
 * and content, including links that Markdown resolves using document-wide definitions.
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { marked } from 'marked';
import {
  entryHeadings,
  isEntryHeading,
  renderHistory,
} from './lib/spec-changelog-code.mjs';

/** Exclude the reserved output so it cannot become an input to its own assembly. */
const HISTORY_FILE = 'HISTORY.generated.md';

/** Identify calendar-date prefixes in the index and in the parsed title of an entry. */
const HEADING_DATE = /^(\d{4}-\d{2}-\d{2})(?:\s|$)/u;

/** Match the Unicode case and whitespace rules of GFM reference labels. */
function referenceKey(label) {
  return label
    .replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/gu, '$1')
    .trim()
    .replace(/\s+/gu, ' ')
    .toLowerCase()
    .toUpperCase()
    .toLowerCase();
}

/** Collect unresolved reference candidates without treating links or code as prose. */
function referenceUses(tokens) {
  const uses = new Set();
  const excluded = new WeakSet();
  marked.walkTokens(tokens, (token) => {
    if ((token.type === 'link' || token.type === 'image') && token.tokens) {
      marked.walkTokens(token.tokens, (child) => excluded.add(child));
    }
    if (
      token.type !== 'text' ||
      token.tokens ||
      token.escaped ||
      excluded.has(token)
    )
      return;
    for (const match of token.raw.matchAll(
      /(?<!\\)\[((?:\\.|[^[\]\\])+?)\](?:\[((?:\\.|[^[\]\\])*)\])?/gu,
    )) {
      uses.add(referenceKey(match[2] || match[1]));
    }
  });
  return uses;
}

/** Keep renderer errors attributable to the affected entry. */
function renderEntry(tokens, name) {
  try {
    return renderHistory(tokens).html;
  } catch (error) {
    throw new Error(`${name}: ${error.message}`, { cause: error });
  }
}

/** Validate a standalone entry before it can consume or be affected by adjacent text. */
function readEntry(directory, name) {
  if (!name.endsWith('.md'))
    throw new Error(`${name}: entry files must use .md`);
  const text = readFileSync(path.join(directory, name), 'utf8');
  const tokens = marked.lexer(text);
  const heading = tokens[0];
  if (!isEntryHeading(heading) || !heading.raw.startsWith('## ')) {
    throw new Error(
      `${name}: expected a dated second-level entry heading at the top`,
    );
  }
  const date = HEADING_DATE.exec(heading.text)?.[1];
  if (
    !date ||
    !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date
  ) {
    throw new Error(`${name}: expected a valid YYYY-MM-DD date`);
  }
  const title = /^\d{4}-\d{2}-\d{2} — (.*)$/u.exec(heading.text)?.[1]?.trim();
  if (!title)
    throw new Error(
      `${name}: expected a nonempty title after the date and em dash`,
    );
  if (entryHeadings(tokens).length !== 1) {
    throw new Error(`${name}: only one second-level entry heading is allowed`);
  }
  if (!text.endsWith('\n'))
    throw new Error(`${name}: entry must end with a newline`);
  return {
    name,
    text,
    date,
    title,
    heading: heading.text,
    html: renderEntry(tokens, name),
    definitions: new Set(Object.keys(tokens.links).map(referenceKey)),
    uses: referenceUses(tokens),
  };
}

/** Compare each assembled section using the document's resolved tokens, including its links. */
function assemble(entries) {
  const history = entries.map((entry) => entry.text).join('');
  const tokens = marked.lexer(history);
  const boundaries = [];
  for (const [index, token] of tokens.entries()) {
    if (isEntryHeading(token)) boundaries.push(index);
  }
  for (const [index, entry] of entries.entries()) {
    const start = boundaries[index];
    const end = boundaries[index + 1] ?? tokens.length;
    const previous = entries[index - 1];
    if (
      start === undefined ||
      tokens[start].text !== entry.heading ||
      (index === 0 && start !== 0)
    ) {
      throw new Error(
        `${entry.name}: expected its second-level entry heading${previous ? ` after ${previous.name}` : ' at the start of history'}`,
      );
    }
    if (renderEntry(tokens.slice(start, end), entry.name) !== entry.html) {
      throw new Error(
        `${entry.name}: assembled content or links differ from the standalone entry`,
      );
    }
  }
  if (boundaries.length > entries.length) {
    throw new Error(
      `${entries.at(-1).name}: unexpected second-level heading in assembled history`,
    );
  }
  for (const entry of entries) {
    for (const label of entry.uses) {
      if (entry.definitions.has(label)) continue;
      const owner = entries.find(
        (other) => other !== entry && other.definitions.has(label),
      );
      if (owner)
        throw new Error(
          `${entry.name}: reference label is defined in ${owner.name}`,
        );
    }
  }
  return history;
}

/** Both modes check the complete input before writing output. */
function main() {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || !['--check', '--assemble'].includes(mode)) {
    throw new Error(
      'Usage: node scripts/spec-changelog.mjs --check|--assemble',
    );
  }
  const specs = path.join(process.cwd(), 'docs/specs');
  const index = marked.lexer(
    readFileSync(path.join(specs, 'spec-changelog.md'), 'utf8'),
  );
  if (entryHeadings(index).some((heading) => HEADING_DATE.test(heading.text))) {
    throw new Error(
      'spec-changelog.md: dated headings belong in changelog/ entry files',
    );
  }

  const directory = path.join(specs, 'changelog');
  const identities = new Map();
  const entries = readdirSync(directory)
    .filter((name) => name !== HISTORY_FILE)
    .sort()
    .map((name) => {
      const entry = readEntry(directory, name);
      const identity = `${entry.date}\n${entry.title}`;
      const duplicate = identities.get(identity);
      if (duplicate)
        throw new Error(`${name}: duplicate date and title in ${duplicate}`);
      identities.set(identity, name);
      return entry;
    })
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  const history = assemble(entries);
  if (mode === '--assemble') process.stdout.write(history);
  else console.log(`Spec changelog: ${entries.length} valid entries`);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
