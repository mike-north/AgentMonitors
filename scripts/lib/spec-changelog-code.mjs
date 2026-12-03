/** Read specification history with the same GFM grammar in validation and navigation checks. */
import { marked } from 'marked';

/** A level-two heading is reserved for an entry, even when nested in a container. @internal */
export function isEntryHeading(token) {
  return token?.type === 'heading' && token.depth === 2;
}

/** Find headings in the index and entry bodies, including nested headings. @internal */
export function entryHeadings(tokens) {
  const headings = [];
  marked.walkTokens(tokens, (token) => {
    if (isEntryHeading(token)) headings.push(token);
  });
  return headings;
}

/** Render parsed Markdown and record destinations only when the renderer emits them. */
class HistoryRenderer extends marked.Renderer {
  /** Preserve the order of visible link and image destinations, including repeated ones. */
  destinations = [];

  /** A raw anchor must close before the entry ends. */
  anchorOpen = false;

  link(token) {
    this.destinations.push(token.href);
    return super.link(token);
  }

  image(token) {
    this.destinations.push(token.href);
    return super.image(token);
  }

  /** Keep raw HTML bounded where the Markdown lexer treats it as opaque. */
  html(token) {
    const tag = token.text.trim();
    if (/^(?:<!--(?!>|->)(?:(?!--)[\s\S])*-->[ \t\r\n\f]*)+$/u.test(tag))
      return token.text;

    const anchor =
      /^<a[ \t\r\n\f]+href[ \t\r\n\f]*=[ \t\r\n\f]*(?:"([^"]*)"|'([^']*)')[ \t\r\n\f]*>$/iu.exec(
        tag,
      );
    if (anchor && !this.anchorOpen) {
      this.anchorOpen = true;
      this.destinations.push(anchor[1] ?? anchor[2]);
      return token.text;
    }
    if (this.anchorOpen && /^<\/a[ \t\r\n\f]*>$/iu.test(tag)) {
      this.anchorOpen = false;
      return token.text;
    }
    const image =
      /^<img[ \t\r\n\f]+src[ \t\r\n\f]*=[ \t\r\n\f]*(?:"([^"]*)"|'([^']*)')(?:[ \t\r\n\f]+alt[ \t\r\n\f]*=[ \t\r\n\f]*(?:"[^"]*"|'[^']*'))?[ \t\r\n\f]*\/?>$/iu.exec(
        tag,
      );
    if (image) {
      this.destinations.push(image[1] ?? image[2]);
      return token.text;
    }
    throw new Error(
      'expected a closed HTML comment, an anchor with a quoted href, or an image with a quoted src',
    );
  }
}

/** Render content for comparison without changing the bytes written to history. @internal */
export function renderHistory(tokens) {
  const renderer = new HistoryRenderer();
  const html = marked.parser(tokens, { ...marked.defaults, renderer });
  if (renderer.anchorOpen) throw new Error('unclosed HTML anchor');
  return { html, destinations: renderer.destinations };
}
