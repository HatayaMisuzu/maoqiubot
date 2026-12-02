const ALLOWED_TAGS = new Set([
  'a',
  'blockquote',
  'br',
  'code',
  'dd',
  'del',
  'details',
  'div',
  'dl',
  'dt',
  'em',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'li',
  'ol',
  'p',
  'pre',
  's',
  'span',
  'strong',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'th',
  'thead',
  'tr',
  'ul'
]);

const DROP_SUBTREE_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'svg',
  'math',
  'template',
  'noscript',
  'form',
  'input',
  'textarea',
  'select',
  'button',
  'img',
  'video',
  'audio',
  'source',
  'link',
  'meta',
  'base'
]);

const LANGUAGE_CLASS = /^language-[a-z0-9_+-]{1,32}$/i;
const POSITIVE_INT = /^[1-9]\d{0,3}$/;

/**
 * Validate an external HTTP(S) URL without embedded credentials.
 * @param {string} raw
 * @returns {boolean}
 */
export function isSafeHttpUrl(raw) {
  try {
    const target = new URL(String(raw));
    return (target.protocol === 'http:' || target.protocol === 'https:') && !target.username && !target.password;
  } catch {
    return false;
  }
}

/**
 * Sanitize an HTML string using a strict element/attribute allowlist and
 * append safe DOM nodes into the target container without touching innerHTML.
 * @param {Element} container
 * @param {string} html
 * @param {{ DOMParserImpl?: typeof DOMParser, targetDoc?: Document }} [options]
 */
export function appendSanitizedHtml(container, html, options = {}) {
  const ParserCtor = options.DOMParserImpl ?? globalThis.DOMParser;
  const targetDoc = options.targetDoc ?? container.ownerDocument;
  const parsed = new ParserCtor().parseFromString(`<!doctype html><html><body>${String(html)}</body></html>`, 'text/html');
  const fragment = targetDoc.createDocumentFragment();

  /** @param {Node} node @param {Node} parent */
  function walk(node, parent) {
    if (node.nodeType === 3) {
      parent.appendChild(targetDoc.createTextNode(node.nodeValue ?? ''));
      return;
    }
    if (node.nodeType !== 1) return;
    const el = /** @type {Element} */ (node);
    const tag = el.tagName.toLowerCase();
    if (DROP_SUBTREE_TAGS.has(tag)) return;
    if (!ALLOWED_TAGS.has(tag)) {
      for (const child of Array.from(el.childNodes)) walk(child, parent);
      return;
    }
    const clean = targetDoc.createElement(tag);
    if (tag === 'a') {
      const href = el.getAttribute('href');
      if (href && isSafeHttpUrl(href)) {
        clean.setAttribute('href', href);
        clean.setAttribute('target', '_blank');
        clean.setAttribute('rel', 'noopener noreferrer');
      }
      const title = el.getAttribute('title');
      if (title) clean.setAttribute('title', title.slice(0, 300));
    } else if (tag === 'code') {
      const classAttr = el.getAttribute('class') ?? '';
      const safeClasses = classAttr.split(/\s+/).filter(token => LANGUAGE_CLASS.test(token));
      if (safeClasses.length) clean.setAttribute('class', safeClasses.join(' '));
    } else if (tag === 'ol') {
      const start = el.getAttribute('start');
      if (start && POSITIVE_INT.test(start)) clean.setAttribute('start', start);
    } else if (tag === 'td' || tag === 'th') {
      const colspan = el.getAttribute('colspan');
      const rowspan = el.getAttribute('rowspan');
      if (colspan && POSITIVE_INT.test(colspan)) clean.setAttribute('colspan', colspan);
      if (rowspan && POSITIVE_INT.test(rowspan)) clean.setAttribute('rowspan', rowspan);
    }
    for (const child of Array.from(el.childNodes)) walk(child, clean);
    parent.appendChild(clean);
  }

  for (const child of Array.from(parsed.body.childNodes)) walk(child, fragment);
  container.appendChild(fragment);
}
