/**
 * The split preserves an immutable source fixture from dadec7d11c7309d3cdf038d2f63a95705eabe53a.
 * The compressed fixture keeps the complete historical bytes available in shallow checkouts.
 * Integration cases exercise the same file-only workflow used for future spec changes.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { marked } from 'marked';
import { describe, expect, it } from 'vitest';
import { renderHistory } from './lib/spec-changelog-code.mjs';

const root = path.resolve(import.meta.dirname, '..');
const script = path.join(root, 'scripts/spec-changelog.mjs');
const generated = 'HISTORY.generated.md';

/** Generated output is not authoring input, including in preservation and navigation checks. */
function entryNames(directory: string): string[] {
  return readdirSync(directory).filter((name) => name !== generated);
}

/** Every second-level heading terminates an entry; third-level subsections belong to its body. */
function datedEntries(text: string): string[] {
  return text
    .split(/(?=^## )/m)
    .filter((part) => /^## \d{4}-\d{2}-\d{2} /u.test(part));
}

/** A fixture has only the index and entry directory; no generated history is tracked. */
function fixture(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'changelog-'));
  mkdirSync(path.join(dir, 'docs/specs/changelog'), { recursive: true });
  writeFileSync(
    path.join(dir, 'docs/specs/spec-changelog.md'),
    '# Spec Changelog\n',
  );
  return dir;
}

function entry(dir: string, name: string, text: string): void {
  mkdirSync(path.join(dir, 'docs/specs/changelog'), { recursive: true });
  writeFileSync(path.join(dir, 'docs/specs/changelog', name), text);
}

function run(dir: string, mode = '--check') {
  return spawnSync(process.execPath, [script, mode], {
    cwd: dir,
    encoding: 'utf8',
  });
}

/** Inspect the destinations emitted by the renderer, preserving order and repeated links. */
function classifyLinks(text: string): {
  targets: string[];
  unclassified: string[];
} {
  const targets: string[] = [];
  const unclassified: string[] = [];
  for (const destination of renderHistory(marked.lexer(text)).destinations) {
    if (!destination || /^(?:[a-z][a-z\d+.-]*:|\/|#|\?)/iu.test(destination))
      continue;
    if (/&(?:#\d+|#x[\da-f]+|[a-z][\da-z]+);/iu.test(destination)) {
      unclassified.push(`entity in destination: ${destination}`);
    } else {
      targets.push(destination);
    }
  }
  return { targets, unclassified };
}

/** Fail closed on link syntax this check cannot classify; assembly itself stays format-agnostic. */
function relativeLinks(text: string): string[] {
  const { targets, unclassified } = classifyLinks(text);
  expect(unclassified, 'Unclassified link syntax').toEqual([]);
  return targets;
}

/** Collect every unknown or missing destination; do not stop at the first problematic link. */
function navigationProblems(text: string, base: string): string[] {
  const { targets, unclassified } = classifyLinks(text);
  const problems = unclassified.map((value) => `Unclassified: ${value}`);
  for (const target of targets) {
    try {
      if (
        !existsSync(
          path.resolve(
            base,
            decodeURIComponent(target.split(/[?#]/u)[0] ?? ''),
          ),
        )
      ) {
        problems.push(`Missing: ${target}`);
      }
    } catch (error) {
      problems.push(`Unclassified: ${target}: ${String(error)}`);
    }
  }
  return problems;
}

describe('spec changelog', () => {
  it.each(['[ẞ]', '[Straße]'])(
    'rejects Unicode-folded cross-entry reference %s',
    (use) => {
      const dir = fixture();
      entry(dir, 'one.md', `## 2026-12-03 — One\n\n${use}\n`);
      entry(
        dir,
        'two.md',
        '## 2026-12-02 — Two\n\n[SS]: ../target.md\n\n[STRASSE]: ../target.md\n',
      );
      expect(run(dir).status).toBe(1);
    },
  );

  it.each([
    '<a href = "../004-validation-testing.md">Contract</a>',
    '<img src = "../image.png" alt = "Diagram">',
    '<!-- first --> <!-- second -->',
  ])('accepts bounded HTML %s', (body) => {
    const dir = fixture();
    const one = `## 2026-12-03 — One\n\n${body}\n\n`;
    const two = '## 2026-12-02 — Two\n\nBody\n';
    entry(dir, 'one.md', one);
    entry(dir, 'two.md', two);
    const result = run(dir, '--assemble');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(one + two);
  });
  it.each([
    ['full reference', '[See][spec]'],
    ['collapsed reference', '[spec][]'],
    ['shortcut reference', '[spec]'],
    ['case and whitespace', '[See][SOME  LABEL]'],
    ['Unicode case folding', '[École]'],
    ['unmatched code delimiter', '`\n\n[spec]'],
    ['indented paragraph continuation', 'Details follow\n    [spec]'],
    ['escaped backticks', '\\` [spec] \\`'],
  ])('rejects cross-entry reference resolution in %s', (_name, use) => {
    const dir = fixture();
    entry(dir, 'one.md', `## 2026-12-03 — One\n\n${use}\n`);
    entry(
      dir,
      'two.md',
      '## 2026-12-02 — Two\n\n[spec]: ../target.md\n\n[some label]: ../target.md\n\n[ÉCOLE]: ../target.md\n',
    );
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'one.md: assembled content or links differ',
    );
  });

  it('allows locally defined references and labels in code', () => {
    const dir = fixture();
    entry(
      dir,
      'one.md',
      '## 2026-12-03 — One\n\n[local][local]\n\n[local]: ../target.md\n\n`[other]`\n\n```md\n[other]\n```\n',
    );
    entry(dir, 'two.md', '## 2026-12-02 — Two\n\n[other]: ../target.md\n');
    expect(run(dir).status).toBe(0);
  });

  it('rejects a local reference whose destination changes after assembly', () => {
    const dir = fixture();
    entry(
      dir,
      'one.md',
      '## 2026-12-03 — One\n\n[See][some label]\n\n[Some  Label]: ../one.md\n',
    );
    entry(
      dir,
      'two.md',
      '## 2026-12-02 — Two\n\n[See][some label]\n\n[some label]: ../two.md\n',
    );
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'two.md: assembled content or links differ',
    );
  });

  it('accepts an inline link that shares a label with an independent local reference', () => {
    const dir = fixture();
    const one = '## 2026-12-03 — One\n\n[spec](../005-cli-reference.md)\n';
    const two =
      '## 2026-12-02 — Two\n\n[Details][spec]\n\n[spec]: ../004-validation-testing.md\n';
    entry(dir, 'one.md', one);
    entry(dir, 'two.md', two);
    const result = run(dir, '--assemble');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(one + two);
  });

  it('allows repeated reference definitions when both entries render the same links', () => {
    const dir = fixture();
    const body = '\n[Contract][spec]\n\n[spec]: ../004-validation-testing.md\n';
    const one = `## 2026-12-03 — One\n${body}`;
    const two = `## 2026-12-02 — Two\n${body}`;
    entry(dir, 'one.md', one);
    entry(dir, 'two.md', two);
    const result = run(dir, '--assemble');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(one + two);
  });

  it('rejects an HTML comment that consumes the next entry heading', () => {
    const dir = fixture();
    entry(dir, 'one.md', '## 2026-12-03 — One\n\n<!-- example\n');
    entry(dir, 'two.md', '## 2026-12-02 — Two\n\nBody\n');
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('one.md');
  });

  it('rejects an open raw HTML block even if a following heading is lexed as Markdown', () => {
    const dir = fixture();
    entry(dir, 'one.md', '## 2026-12-03 — One\n\n<details>\n\n');
    entry(dir, 'two.md', '## 2026-12-02 — Two\n\nBody\n');
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('one.md');
  });

  it.each(['```md\nExample\n', '~~~\nExample\n'])(
    'rejects a fence that consumes the following entry',
    (body) => {
      const dir = fixture();
      entry(dir, 'one.md', `## 2026-12-03 — One\n\n${body}`);
      entry(dir, 'two.md', '## 2026-12-02 — Two\n\nBody\n');
      const result = run(dir);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('one.md');
    },
  );

  it('checks links in ordered list continuation lines', () => {
    const dir = fixture();
    expect(
      navigationProblems(
        '100. More details\n     [Spec](../missing.md)\n',
        dir,
      ),
    ).toEqual(['Missing: ../missing.md']);
    expect(
      navigationProblems(
        '100. More details\n         [Spec](../missing.md)\n',
        dir,
      ),
    ).toEqual(['Missing: ../missing.md']);
  });

  it('keeps indented code inside a list out of navigation checks', () => {
    expect(
      relativeLinks('100. Details\n\n         [Example](../literal.md)\n'),
    ).toEqual([]);
  });

  it('accepts literal fence punctuation in an indented list code block', () => {
    const dir = fixture();
    const one = '## 2026-12-03 — One\n\n-     ```md\n';
    const two = '## 2026-12-02 — Two\n\nBody\n';
    entry(dir, 'one.md', one);
    entry(dir, 'two.md', two);
    const result = run(dir, '--assemble');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(one + two);
  });

  it('accepts a code fence that ends with its list item without consuming the following entry', () => {
    const dir = fixture();
    const one = '## 2026-12-03 — One\n\n- ```md\n  Example\n';
    const two = '## 2026-12-02 — Two\n\nBody\n';
    entry(dir, 'one.md', one);
    entry(dir, 'two.md', two);
    const result = run(dir, '--assemble');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(one + two);
  });

  it('directs contributors to add entry files in the interaction and reliability specifications', () => {
    for (const name of [
      '007-agent-facing-interaction.md',
      '008-reliability-process-hygiene.md',
    ]) {
      const text = readFileSync(path.join(root, 'docs/specs', name), 'utf8');
      expect(text).toContain('entry file under `docs/specs/changelog/`');
      expect(text).not.toMatch(/\[spec-changelog\.md\]\([^)]*\) entry/u);
    }
  });

  it('accepts a fenced heading and link as literal entry content', () => {
    const dir = fixture();
    const text =
      '## 2026-11-25 — Example\n\n```md\n## 2026-11-24 — Example heading\n[Spec](../004-validation-testing.md)\n```\n';
    entry(dir, 'example.md', text);
    const checked = run(dir);
    expect(checked.status, checked.stderr).toBe(0);
    expect(run(dir, '--assemble').stdout).toBe(text);
  });

  it.each([
    [
      'tilde fence',
      '~~~md\n## 2026-11-24 — Literal\n[Spec](../literal.md)\n~~~\n',
    ],
    [
      'indented code',
      '    ## 2026-11-24 — Literal\n    [Spec](../literal.md)\n',
    ],
    [
      'list fence',
      '- ```md\n  ## 2026-11-24 — Literal\n  [Spec](../literal.md)\n  ```\n',
    ],
  ])('ignores literal entry headings in %s', (_name, body) => {
    const dir = fixture();
    const text = `## 2026-11-25 — Example\n\n${body}`;
    entry(dir, 'example.md', text);
    expect(run(dir).status).toBe(0);
    expect(run(dir, '--assemble').stdout).toBe(text);
  });

  it('rejects a real second heading after a list fence closes', () => {
    const dir = fixture();
    entry(
      dir,
      'example.md',
      '## 2026-11-25 — Example\n\n- ```md\n  ## Literal\n  ```\n\n## 2026-11-24 — Real second entry\n',
    );
    expect(run(dir).status).toBe(1);
    expect(run(dir).stderr).toContain('second-level entry heading');
  });

  it('ignores the reserved generated history filename during validation and assembly', () => {
    const dir = fixture();
    const text = '## 2026-11-25 — Actual entry\n\nKeep this.\n';
    entry(dir, 'entry.md', text);
    entry(
      dir,
      'HISTORY.generated.md',
      '# Old generated output is not an entry\n',
    );
    expect(run(dir).status).toBe(0);
    expect(run(dir, '--assemble').stdout).toBe(text);
  });

  it('assembles HTML links and reference definitions without interpreting or rewriting them', () => {
    const dir = fixture();
    const text =
      '## 2026-11-25 — Navigation\n\n<a href="../004-validation-testing.md">Contract</a>\n\n[Spec][spec]\n\n[spec]: ../004-validation-testing.md "Title"\n';
    entry(dir, 'navigation.md', text);
    expect(run(dir).status).toBe(0);
    expect(run(dir, '--assemble').stdout).toBe(text);
  });

  it('keeps HTML and reference navigation at the same existing file in both views', () => {
    const dir = fixture();
    writeFileSync(path.join(dir, 'docs/specs/target.md'), '# Target\n');
    const text =
      '## 2026-11-25 — Navigation\n\n<a href="../target.md">Contract</a>\n\n[Spec][spec]\n\n[spec]: ../target.md "Title"\n';
    entry(dir, 'entry.md', text);
    const directory = path.join(dir, 'docs/specs/changelog');
    expect(navigationProblems(text, directory)).toEqual([]);
    const assembled = run(dir, '--assemble');
    expect(assembled.status, assembled.stderr).toBe(0);
    expect(assembled.stdout).toBe(text);
    writeFileSync(path.join(directory, generated), assembled.stdout);
    expect(navigationProblems(assembled.stdout, directory)).toEqual([]);
    expect(run(dir).status).toBe(0);
  });

  it('checks rendered links and images in order and ignores unused definitions', () => {
    expect(
      relativeLinks(
        '[Text][missing] [Spec][spec] <img src="../raw.png" alt="Diagram"> ![Diagram](../diagram.png) [Again][spec]\n\n[spec]: ../spec.md\n[unused]: ../unused.md\n',
      ),
    ).toEqual(['../spec.md', '../raw.png', '../diagram.png', '../spec.md']);
  });

  it('assembles exactly the ordered entry file bytes and nothing else', () => {
    const directory = path.join(root, 'docs/specs/changelog');
    const files = entryNames(directory)
      .sort()
      .map((name) => readFileSync(path.join(directory, name), 'utf8'));
    const expected = files
      .toSorted((a, b) => b.slice(3, 13).localeCompare(a.slice(3, 13)))
      .join('');
    const result = run(root, '--assemble');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(expected);
  });

  it.each([
    ['code span', '`[Spec](../004-validation-testing.md)`\n'],
    ['fenced code', '```md\n[Spec](../004-validation-testing.md)\n```\n'],
    ['indented code', '    [Spec](../004-validation-testing.md)\n'],
    [
      'quoted fenced code',
      '> ```md\n> [Spec](../004-validation-testing.md)\n> ```\n',
    ],
  ])('preserves literal Markdown in a %s byte for byte', (_name, body) => {
    const dir = fixture();
    const text = `## 2026-11-25 — Literals\n\n${body}`;
    entry(dir, 'literal.md', text);
    expect(run(dir, '--assemble').stdout).toBe(text);
  });

  it.each([
    ['double-quoted title', '[Spec](../004-validation-testing.md "A title")'],
    ['single-quoted title', "[Spec](../004-validation-testing.md 'A title')"],
    ['angle delimiters', '[Spec](<../004-validation-testing.md>)'],
    [
      'angle delimiters and title',
      '[Spec](<../004-validation-testing.md> "A title")',
    ],
    ['image', '![Spec](../diagram.png "Diagram")'],
    ['balanced parentheses', '[Spec](../a(b).md)'],
    ['escaped destination', '[Spec](../a\\(b\\).md)'],
    [
      'multiline whitespace',
      '[Spec](  <../004-validation-testing.md>\n  "A title"  )',
    ],
    ['spaces in an angle destination', '[Spec](<../a b.md> "Title")'],
    [
      'query and fragment dot segments',
      '[Spec](../spec.md?next=/../x#part/../y)',
    ],
  ])('copies a %s without changing any syntax', (_name, input) => {
    const dir = fixture();
    entry(dir, 'syntax.md', `## 2026-11-25 — Syntax\n\n${input}\n`);
    expect(run(dir, '--assemble').stdout).toBe(
      `## 2026-11-25 — Syntax\n\n${input}\n`,
    );
  });

  it('extracts titled and delimited link and image destinations while excluding code', () => {
    const text =
      '[Spec](../spec.md "Title") ![Image](<../image.png> "Title") `[Literal](../code.md)`\n\n```md\n[Fenced](../fenced.md)\n```\n\n    [Indented](../indented.md)\n';
    expect(relativeLinks(text)).toEqual(['../spec.md', '../image.png']);
  });

  it('copies Unicode and CRLF line endings byte for byte', () => {
    const dir = fixture();
    const text =
      '## 2026-11-25 — Unicode\r\n\r\nPréface 😀 [Spec](<../spec.md> "Title")\r\n\r\n```md\r\n[Literal](../code.md)\r\n```\r\n';
    entry(dir, 'unicode.md', text);
    expect(run(dir, '--assemble').stdout).toBe(text);
  });

  it('checks escaped link destinations while assembly keeps the exact source', () => {
    const dir = fixture();
    const text =
      '## 2026-11-25 — Escaping\n\n[Entity](../a&amp;b.md "Title") [Escape](../a\\(b\\).md)\n';
    expect(classifyLinks(text)).toEqual({
      targets: ['../a(b).md'],
      unclassified: ['entity in destination: ../a&amp;b.md'],
    });
    entry(dir, 'escaping.md', text);
    expect(run(dir, '--assemble').stdout).toBe(text);
  });

  it('accepts reference-style definitions and copies them unchanged', () => {
    const dir = fixture();
    entry(
      dir,
      'reference.md',
      '## 2026-11-25 — Reference\n\n[Spec][spec]\n\n[spec]: ../004-validation-testing.md "Title"\n',
    );
    expect(run(dir).status).toBe(0);
    expect(run(dir, '--assemble').stdout).toBe(
      readFileSync(path.join(dir, 'docs/specs/changelog/reference.md'), 'utf8'),
    );
  });

  it('retains reference examples inside code without treating them as definitions', () => {
    const dir = fixture();
    const text =
      '## 2026-11-25 — Reference examples\n\n`[spec]: ../004-validation-testing.md`\n\n~~~md\n[spec]: ../004-validation-testing.md\n~~~\n\n    [spec]: ../004-validation-testing.md\n';
    entry(dir, 'reference-code.md', text);
    expect(run(dir).status).toBe(0);
    expect(run(dir, '--assemble').stdout).toBe(text);
  });

  it('resolves every relative link from its entry file location', () => {
    const directory = path.join(root, 'docs/specs/changelog');
    const original = gunzipSync(
      readFileSync(
        path.join(
          import.meta.dirname,
          'fixtures/spec-changelog-before-split.md.gz',
        ),
      ),
    ).toString('utf8');
    const historicalHeadings = new Set(
      datedEntries(original).map((text) => text.split('\n')[0]),
    );
    let historicalTargets = 0;
    const missing = entryNames(directory).flatMap((name) => {
      const text = readFileSync(path.join(directory, name), 'utf8');
      if (historicalHeadings.has(text.split('\n')[0]))
        historicalTargets += classifyLinks(text).targets.length;
      return navigationProblems(text, directory).map(
        (target) => `${name}: ${target}`,
      );
    });
    expect(missing).toEqual([]);
    // The fixed corpus has 80 migrated destinations; masking must not silently omit any.
    expect(historicalTargets).toBe(80);
  });

  it('resolves every relative link at the documented generated history location', () => {
    const index = readFileSync(
      path.join(root, 'docs/specs/spec-changelog.md'),
      'utf8',
    );
    const location = 'docs/specs/changelog/HISTORY.generated.md';
    expect(index).toContain(`\`${location}\``);
    const scripts = JSON.parse(
      readFileSync(path.join(root, 'package.json'), 'utf8'),
    ).scripts;
    expect(scripts['specs:changelog']).toContain(`> ${location}`);
    const assembled = run(root, '--assemble');
    expect(assembled.status, assembled.stderr).toBe(0);
    expect(relativeLinks(assembled.stdout).length).toBeGreaterThan(0);
    expect(
      navigationProblems(
        assembled.stdout,
        path.dirname(path.resolve(root, location ?? '')),
      ),
    ).toEqual([]);
  });

  it('copies file links, fragments, external URLs and anchors unchanged', () => {
    const dir = fixture();
    entry(
      dir,
      'links.md',
      '## 2026-11-25 — Links\n\n[Spec](../004-validation-testing.md#5) [Product](../../product/roadmap.md) [Sibling](./other.md) [Bare](other.md) [External](https://example.com/x) [Anchor](#detail)\n',
    );
    expect(run(dir, '--assemble').stdout).toBe(
      readFileSync(path.join(dir, 'docs/specs/changelog/links.md'), 'utf8'),
    );
  });

  it('preserves original entries except for the exact one-time migrated link prefixes', () => {
    const original = gunzipSync(
      readFileSync(
        path.join(
          import.meta.dirname,
          'fixtures/spec-changelog-before-split.md.gz',
        ),
      ),
    ).toString('utf8');
    const entries = datedEntries(original);
    expect(entries).toHaveLength(393);
    const originalHeadings = new Set(
      entries.slice(6).map((part) => part.split('\n')[0]),
    );
    const migratedFiles = entryNames(path.join(root, 'docs/specs/changelog'));
    expect(
      migratedFiles.filter((name) =>
        originalHeadings.has(
          readFileSync(
            path.join(root, 'docs/specs/changelog', name),
            'utf8',
          ).split('\n')[0],
        ),
      ),
    ).toHaveLength(387);
    // Six later records on main supplement the original 387; preserve all of them.
    expect(
      entryNames(path.join(root, 'docs/specs/changelog')).filter((name) =>
        /^\d{4}-\d{2}-\d{2}-\d{4}-(?!0000-main-)/u.test(name),
      ),
    ).toHaveLength(393);
    const assembled = run(root, '--assemble');
    expect(assembled.status, assembled.stderr).toBe(0);
    const actual = datedEntries(assembled.stdout);
    // New entries may precede or interleave the historical entries, but never replace them.
    const historical = actual.filter((part) =>
      entries.some((old) => old.split('\n')[0] === part.split('\n')[0]),
    );
    // The frozen corpus contains 80 simple inline link prefixes. Relocation changes only
    // ./ to ../ and ../ to ../../ after ](; every other character must remain identical.
    expect((entries.join('').match(/\]\(\.\.?\//gu) ?? []).length).toBe(80);
    const relocated = entries.map((text) =>
      text.replace(
        /(\]\()(\.\.?\/)/gu,
        (_match: string, opening: string, prefix: string) =>
          opening + (prefix === './' ? '../' : '../../'),
      ),
    );
    expect(historical).toEqual(
      relocated.toSorted((a, b) =>
        b.slice(3, 13).localeCompare(a.slice(3, 13)),
      ),
    );
    expect(new Set(historical.map((part) => part.split('\n')[0])).size).toBe(
      393,
    );
  });

  it('preserves every entry added to main after the original split', () => {
    const original = gunzipSync(
      readFileSync(
        path.join(import.meta.dirname, 'fixtures/spec-changelog-main.md.gz'),
      ),
    ).toString('utf8');
    const old = gunzipSync(
      readFileSync(
        path.join(
          import.meta.dirname,
          'fixtures/spec-changelog-before-split.md.gz',
        ),
      ),
    ).toString('utf8');
    const oldHeadings = new Set(
      datedEntries(old).map((part) => part.split('\n')[0]),
    );
    const added = datedEntries(original).filter(
      (part) => !oldHeadings.has(part.split('\n')[0]),
    );
    const assembled = run(root, '--assemble');
    expect(assembled.status, assembled.stderr).toBe(0);
    const actual = datedEntries(assembled.stdout);
    for (const part of added) {
      const relocated = part.replace(
        /(\]\()(\.\.?\/)/gu,
        (_match: string, opening: string, prefix: string) =>
          opening + (prefix === './' ? '../' : '../../'),
      );
      expect(
        actual.filter((item) => item.split('\n')[0] === part.split('\n')[0]),
      ).toEqual([relocated]);
    }
    expect(added.length).toBeGreaterThan(0);
    const headings = new Set(
      datedEntries(original).map((part) => part.split('\n')[0]),
    );
    const actualHeadings = actual
      .filter((part) => headings.has(part.split('\n')[0]))
      .map((part) => part.split('\n')[0]);
    const expectedHeadings = datedEntries(original)
      .toSorted((a, b) => b.slice(3, 13).localeCompare(a.slice(3, 13)))
      .map((part) => part.split('\n')[0]);
    expect(actualHeadings).toEqual(expectedHeadings);
  });

  it('orders dates descending and equal dates by filename, retaining subsections and references', () => {
    const dir = fixture();
    const first =
      '## 2026-11-24 — Full title (004 §5; 005 §6) — Refs #669\n\nBody.\n\n### Detail\n\nMore.\n\n';
    const second =
      '## 2026-11-24 — Another title\n\nBody without references.\n\n';
    const old = '## 2026-01-01 — Earlier\n\nOld.\n';
    entry(dir, 'z.md', first);
    entry(dir, 'a.md', second);
    entry(dir, '0.md', old);
    expect(run(dir, '--assemble').stdout).toBe(second + first + old);
    expect(run(dir).status).toBe(0);
  });

  it.each([
    ['missing date', '## A title\n\nBody.\n', 'date'],
    ['malformed date', '## 2026-1-02 — Title\n', 'date'],
    ['impossible date', '## 2026-02-30 — Title\n', 'date'],
    ['empty title', '## 2026-11-24 —   \n', 'title'],
    ['closing sequence as title', '## 2026-11-24 — ###\n', 'title'],
    ['missing title', '## 2026-11-24\n', 'title'],
    [
      'second entry',
      '## 2026-11-24 — Title\n\n## 2026-11-23 — Other\n',
      'heading',
    ],
  ])('rejects %s', (_name, contents, diagnostic) => {
    const dir = fixture();
    entry(dir, 'invalid.md', contents);
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(diagnostic);
    expect(result.stderr).toContain('invalid.md');
  });

  it.each(['', ' ###'])(
    'rejects a duplicate date and title with closing suffix %j',
    (suffix) => {
      const dir = fixture();
      entry(dir, 'one.md', '## 2026-11-24 — Same\n\nOne body.\n');
      entry(
        dir,
        'two.md',
        `## 2026-11-24 — Same${suffix}\n\nDifferent body.\n`,
      );
      expect(run(dir).status).toBe(1);
      expect(run(dir).stderr).toContain('duplicate');
    },
  );

  it.each(['## ', '##\t', '  ## '])(
    'rejects a legacy dated heading starting with %j in the index',
    (prefix) => {
      const dir = fixture();
      writeFileSync(
        path.join(dir, 'docs/specs/spec-changelog.md'),
        `# Spec Changelog\n\n${prefix}2026-11-24 — Legacy\n`,
      );
      expect(run(dir).status).toBe(1);
      expect(run(dir).stderr).toContain('spec-changelog.md');
    },
  );

  it('merges two branches that each add exactly one file and validates their result', () => {
    const dir = fixture();
    const git = (...args: string[]): string =>
      execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
    git('init', '-b', 'base');
    git('config', 'user.name', 'Mike North');
    git('config', 'user.email', 'michael.l.north@gmail.com');
    git('config', 'commit.gpgsign', 'false');
    git('add', '.');
    git('commit', '-m', 'Initialize spec index');
    git('checkout', '-b', 'first');
    entry(
      dir,
      'first.md',
      '## 2026-11-24 — First change (004 §5) — Refs #1\n\nFirst.\n\n',
    );
    git('add', '.');
    git('commit', '-m', 'Record first change');
    expect(git('diff', '--name-only', 'base')).toBe(
      'docs/specs/changelog/first.md\n',
    );
    git('checkout', '-b', 'second', 'base');
    entry(dir, 'second.md', '## 2026-11-24 — Second change\n\nSecond.\n');
    git('add', '.');
    git('commit', '-m', 'Record second change');
    expect(git('diff', '--name-only', 'base')).toBe(
      'docs/specs/changelog/second.md\n',
    );
    git('checkout', 'first');
    git('merge', '--no-edit', 'second');
    expect(git('diff', '--name-only', '--diff-filter=U')).toBe('');
    expect(run(dir).status).toBe(0);
    expect(datedEntries(run(dir, '--assemble').stdout)).toHaveLength(2);
  });
});
