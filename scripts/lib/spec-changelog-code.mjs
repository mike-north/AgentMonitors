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
export function nonCodeLines(text) {
  let fence;
  return text.split(/\r?\n/u).map((raw) => {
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
    if (/^(?: {4}|\t)/u.test(quoted.line)) return '';
    const list = /^ {0,3}(?:[-+*]|\d+[.)])[ \t]+/u.exec(quoted.line)?.[0] ?? '';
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
}
