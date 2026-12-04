/**
 * Rich text of the mock: the XML the kernel stores (ezxmltext, and the DocBook of ezrichtext), made from plain text or
 * simple HTML the way a mutation's `format: TEXT` and `format: HTML` make it, and read back as HTML, text and excerpt.
 */

import { escapeXml, unescapeXml } from './util.js';

const XML_HEAD = '<?xml version="1.0" encoding="utf-8"?>\n';
const SECTION_OPEN =
  '<section xmlns:image="http://ez.no/namespaces/ezpublish3/image/" xmlns:xhtml="http://ez.no/namespaces/ezpublish3/xhtml/" xmlns:custom="http://ez.no/namespaces/ezpublish3/custom/">';

/** The XML of paragraphs: one paragraph per block of text parted by an empty line (format TEXT). */
export function xmlFromText(text: string): string {
  const blocks = text
    .replace(/\r\n?/g, '\n')
    .split(/\n\s*\n/)
    .map((b) => b.trim())
    .filter((b) => b !== '');
  return `${XML_HEAD}${SECTION_OPEN}${blocks.map((b) => `<paragraph>${escapeXml(b).replace(/\n/g, ' ')}</paragraph>`).join('')}</section>\n`;
}

const HTML_BLOCK: Record<string, string> = { p: 'paragraph', ul: 'ul', ol: 'ol', li: 'li', table: 'table', tr: 'tr', td: 'td', th: 'th' };
const HTML_INLINE: Record<string, string> = { strong: 'strong', b: 'strong', em: 'emphasize', i: 'emphasize' };

function attribute(tag: string, name: string): string | undefined {
  const match = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return match ? unescapeXml(match[2] ?? match[3] ?? match[4] ?? '') : undefined;
}

/** The XML of simple HTML (format HTML): p, h1 to h6, strong, em, a, lists and tables; other markup is dropped. */
export function xmlFromHtml(html: string): string {
  let out = '';
  const open: string[] = [];
  let inParagraph = false;
  const ensureParagraph = (): void => {
    if (!inParagraph && open.length === 0) {
      out += '<paragraph>';
      inParagraph = true;
    }
  };
  const closeLoose = (): void => {
    if (inParagraph && open.length === 0) {
      out += '</paragraph>';
      inParagraph = false;
    }
  };
  for (const token of html.match(/<[^>]*>|[^<]+/g) ?? []) {
    if (!token.startsWith('<')) {
      if (token.trim() === '' && !inParagraph && open.length === 0) {
        continue;
      }
      ensureParagraph();
      out += escapeXml(unescapeXml(token));
      continue;
    }
    const match = /^<\s*(\/?)\s*([a-zA-Z0-9]+)/.exec(token);
    if (!match) {
      continue;
    }
    const closing = match[1] === '/';
    const name = (match[2] ?? '').toLowerCase();
    const heading = /^h([1-6])$/.exec(name);
    if (heading || name in HTML_BLOCK) {
      const element = heading ? 'header' : (HTML_BLOCK[name] ?? 'paragraph');
      if (!closing) {
        closeLoose();
        const level = heading ? ` level="${heading[1] ?? '1'}"` : '';
        // a list sits in a paragraph, as the kernel stores it
        out += element === 'ul' || element === 'ol' ? (open.length === 0 ? `<paragraph><${element}>` : `<${element}>`) : `<${element}${level}>`;
        if (element === 'li' || element === 'td' || element === 'th') {
          out += '<paragraph>';
        }
        open.push(element);
      } else if (open[open.length - 1] === element) {
        open.pop();
        if (element === 'li' || element === 'td' || element === 'th') {
          out += '</paragraph>';
        }
        out += element === 'ul' || element === 'ol' ? (open.length === 0 ? `</${element}></paragraph>` : `</${element}>`) : `</${element}>`;
      }
      continue;
    }
    if (name in HTML_INLINE) {
      ensureParagraph();
      out += closing ? `</${HTML_INLINE[name] ?? 'emphasize'}>` : `<${HTML_INLINE[name] ?? 'emphasize'}>`;
      continue;
    }
    if (name === 'a') {
      ensureParagraph();
      if (closing) {
        out += '</link>';
      } else {
        const href = attribute(token, 'href') ?? '';
        out += `<link url="${escapeXml(/^(https?:|mailto:|tel:|\/|#)/i.test(href) ? href : '#')}">`;
      }
      continue;
    }
    if (name === 'br' && !closing) {
      ensureParagraph();
      out += '<line/>';
    }
    // anything else is dropped, its text kept
  }
  closeLoose();
  while (open.length > 0) {
    out += `</${open.pop() ?? 'paragraph'}>`;
  }
  return `${XML_HEAD}${SECTION_OPEN}${out}</section>\n`;
}

/** Whether a text is XML of rich text (ezxmltext or DocBook) rather than plain text. */
export function looksLikeRichTextXml(text: string): boolean {
  return /^\s*(<\?xml|<section\b)/.test(text);
}

const XML_TO_HTML: Record<string, string> = {
  paragraph: 'p',
  para: 'p',
  strong: 'strong',
  emphasize: 'em',
  emphasis: 'em',
  ul: 'ul',
  ol: 'ol',
  li: 'li',
  itemizedlist: 'ul',
  orderedlist: 'ol',
  listitem: 'li',
  table: 'table',
  tr: 'tr',
  td: 'td',
  th: 'th',
  literal: 'pre',
  programlisting: 'pre',
};

/** The HTML of stored rich text, as a site shows it (links keep safe addresses only). */
export function htmlFromXml(xml: string): string {
  let out = '';
  const stack: string[] = [];
  let depth = 0;
  const sections: number[] = [];
  for (const token of xml.replace(/<\?xml[^>]*\?>/, '').match(/<[^>]*>|[^<]+/g) ?? []) {
    if (!token.startsWith('<')) {
      out += escapeXml(unescapeXml(token)).replace(/\n/g, ' ');
      continue;
    }
    const match = /^<\s*(\/?)\s*([a-zA-Z:]+)/.exec(token);
    if (!match) {
      continue;
    }
    const closing = match[1] === '/';
    const selfClosing = token.endsWith('/>');
    const name = (match[2] ?? '').replace(/^[a-z]+:/, '');
    if (name === 'section') {
      if (closing) {
        depth = sections.pop() ?? 0;
      } else if (!selfClosing) {
        sections.push(depth);
        depth++;
      }
      continue;
    }
    if (name === 'header' || name === 'title') {
      if (!closing) {
        const level = Math.min(6, Math.max(1, Number(attribute(token, 'level') ?? Math.max(1, depth))));
        stack.push(`h${level}`);
        out += `<h${level}>`;
      } else {
        out += `</${stack.pop() ?? 'h1'}>`;
      }
      continue;
    }
    if (name === 'link') {
      if (closing) {
        out += '</a>';
      } else {
        const href = attribute(token, 'url') ?? attribute(token, 'xlink:href') ?? '#';
        out += `<a href="${escapeXml(/^(https?:|mailto:|tel:|\/|#)/i.test(href) ? href : '#')}">`;
      }
      continue;
    }
    if (name === 'line' && selfClosing) {
      out += '<br>';
      continue;
    }
    const tag = name === 'emphasis' && attribute(token, 'role') === 'strong' ? 'strong' : XML_TO_HTML[name];
    if (!tag) {
      continue;
    }
    // a paragraph that only wraps a list or a table gives no <p> of its own
    if (tag === 'p') {
      if (!closing) {
        stack.push('p');
        out += '<p>';
      } else {
        stack.pop();
        out += '</p>';
      }
      continue;
    }
    if (selfClosing) {
      continue;
    }
    out += closing ? `</${tag}>` : `<${tag}>`;
  }
  return out
    .replace(/<p>\s*(<(ul|ol|table|pre)>)/g, '$1')
    .replace(/(<\/(ul|ol|table|pre)>)\s*<\/p>/g, '$1')
    .replace(/<li><p>([\s\S]*?)<\/p><\/li>/g, '<li>$1</li>')
    .replace(/<(td|th)><p>([\s\S]*?)<\/p><\/\1>/g, '<$1>$2</$1>')
    .replace(/<p><\/p>/g, '')
    .replace(/>\s+</g, '><')
    .trim();
}

/** The plain text of stored rich text: one line per block. */
export function textFromXml(xml: string): string {
  const html = htmlFromXml(xml);
  return unescapeXml(
    html
      .replace(/<\/(p|h[1-6]|li|tr|pre)>/g, '\n')
      .replace(/<br>/g, '\n')
      .replace(/<\/t[dh]>/g, ' ')
      .replace(/<[^>]+>/g, ''),
  )
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l !== '')
    .join('\n');
}

/** The start of a text, cut at a word, ending in an ellipsis when it was cut. */
export function excerpt(text: string, length: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (length <= 0) {
    return '';
  }
  if (flat.length <= length) {
    return flat;
  }
  const cut = flat.slice(0, length);
  const space = cut.lastIndexOf(' ');
  return `${(space > length / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, '')}…`;
}

/** Whether stored rich text has any content (an empty field answers null). */
export function isEmptyRichText(xml: string): boolean {
  return textFromXml(xml) === '' && !/<(embed|img)/.test(xml);
}
