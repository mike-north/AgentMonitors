/**
 * Identify literal block lines for entry framing and conservative navigation checks.
 * This is not a Markdown renderer: the stored text is never replaced by these lines.
 * Backtick/tilde fences, including quoted/list fences, and indented code protect examples
 * from structural checks. Column-zero `##` lines outside those blocks delimit entries.
 */

/** Strip only the requested quote containers, retaining literal `>` characters in code. */
function unquote(line, limit = Infinity) {
  let depth = 0;
  while (depth < limit && /^ {0,3}>[ \t]?/u.test(line)) {
    line = line.replace(/^ {0,3}>[ \t]?/u, '');
    depth++;
  }
  return { line, depth };
}

/** Keep source line boundaries while omitting literal block content. @internal */
export function scanCodeLines(text) {
  let fence;
  let listIndent = 0;
  const lines = text.split(/\r?\n/u).map((raw) => {
    if (fence) {
      const quoted = unquote(raw, fence.depth);
      if (
        raw.trim() &&
        (quoted.depth < fence.depth || !quoted.line.startsWith(fence.indent))
      ) {
        fence = undefined;
      } else {
        const content = quoted.line.slice(fence.indent.length);
        if (
          new RegExp(
            `^ {0,3}${fence.marker}{${fence.length},}[ \\t]*$`,
            'u',
          ).test(content)
        ) {
          fence = undefined;
        }
        return '';
      }
    }
    const quoted = unquote(raw);
    const list = /^ {0,3}(?:[-+*]|\d+[.)])[ \t]+/u.exec(quoted.line)?.[0] ?? '';
    if (list) listIndent = list.length;
    if (/^(?: {4}|\t)/u.test(quoted.line)) {
      if (
        !listIndent ||
        !quoted.line.startsWith(' '.repeat(listIndent)) ||
        quoted.line.startsWith(' '.repeat(listIndent + 4))
      )
        return '';
      return raw;
    }
    if (quoted.line.trim() && !list) listIndent = 0;
    const content = quoted.line.slice(list.length);
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(content);
    if (opening && !(opening[1][0] === '`' && opening[2].includes('`'))) {
      fence = {
        marker: opening[1][0],
        length: opening[1].length,
        depth: quoted.depth,
        indent: ' '.repeat(list.length),
      };
      return '';
    }
    return raw;
  });
  return { lines, unclosedFence: Boolean(fence) };
}

/** Expose prose lines while preserving their original positions. @internal */
export function nonCodeLines(text) {
  return scanCodeLines(text).lines;
}
