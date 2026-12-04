/**
 * Rich text of the mock: the XML the kernel stores (ezxmltext, and the DocBook of ezrichtext), made from plain text or
 * simple HTML the way a mutation's `format: TEXT` and `format: HTML` make it, and read back as HTML, text, excerpt and
 * links. As in the kernel, an external address is stored as an entry of the URL table (`<link url_id="3">`, the
 * site's `urls`), a link to content by its node or object id (`<link node_id="61">`).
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
  const links: boolean[] = [];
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
        if (links.pop()) out += '</link>';
      } else {
        // eznode://61 and ezobject://51 link content, #part a part of the page, a safe address the URL table (as url=,
        // which storedLinks() turns into url_id); an unsafe address keeps its text only, as the kernel refuses it
        const href = (attribute(token, 'href') ?? '').trim();
        const content = /^ez(node|object):\/\/(\d+)(?:#([A-Za-z0-9_.-]+))?$/i.exec(href);
        const anchor = content?.[3] ? ` anchor_name="${escapeXml(content[3])}"` : '';
        const element = content
          ? `<link ${content[1]?.toLowerCase() === 'node' ? 'node_id' : 'object_id'}="${content[2] ?? ''}"${anchor}>`
          : /^#[A-Za-z0-9_.-]+$/.test(href)
            ? `<link anchor_name="${escapeXml(href.slice(1))}">`
            : safeUrl(href) !== null
              ? `<link url="${escapeXml(href)}">`
              : '';
        links.push(element !== '');
        out += element;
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

/** The schemes an external address of a link may have; an address without a scheme is relative to the site. */
const SAFE_SCHEMES = ['http', 'https', 'mailto', 'tel'];

/**
 * An external address a front end may link to, as the kernel's RichText.links gives it: http, https, mailto, tel or
 * relative; entities (numeric ones also without a semicolon), spaces and control characters do not hide a scheme.
 * Anything else (javascript:, data: ..., and a protocol-relative //host) is null.
 */
export function safeUrl(url: string | null | undefined): string | null {
  const trimmed = (url ?? '').trim();
  if (trimmed === '') return null;
  // numeric entities with or without the semicolon, as a browser reads them; beyond U+10FFFF left as they are
  const decode = (text: string): string =>
    unescapeXml(
      text
        .replace(/&#(?:x([0-9a-f]{1,8})|([0-9]{1,10}));?/gi, (entity, hex: string | undefined, dec: string | undefined) => {
          const code = hex !== undefined ? parseInt(hex, 16) : Number(dec);
          return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
        })
        .replace(/&colon;/gi, ':')
        .replace(/&tab;/gi, '\t')
        .replace(/&newline;/gi, '\n'),
    );
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is removed here
  const probe = decode(decode(trimmed)).replace(/[\u0000- \u007f]+/g, '');
  // browsers read a backslash as a slash: //host, \\host and \/host are other hosts, refused as the kernel does
  if (probe.replace(/\\/g, '/').startsWith('//')) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(probe);
  if (scheme) return SAFE_SCHEMES.includes((scheme[1] ?? '').toLowerCase()) ? trimmed : null;
  return /^[^/?#]*:/.test(probe) ? null : trimmed;
}

/** The attributes of a <link> of the stored XML, as the kernel reads them. */
export interface StoredLink {
  urlId: number | null;
  /** The address of the old fixture form `<link url="...">` or of an `href` attribute. */
  href: string | null;
  nodeId: number | null;
  objectId: number | null;
  nodeRemoteId: string | null;
  objectRemoteId: string | null;
  view: string | null;
  anchor: string | null;
}

function linkOf(token: string): StoredLink {
  const int = (name: string): number | null => {
    const value = (attribute(token, name) ?? '').trim();
    return /^\d+$/.test(value) && Number(value) > 0 ? Number(value) : null;
  };
  const text = (name: string): string | null => {
    const value = (attribute(token, name) ?? '').trim();
    return value === '' ? null : value;
  };
  const view = text('view');
  return {
    urlId: int('url_id'),
    href: text('url') ?? text('href') ?? text('xlink:href'),
    nodeId: int('node_id'),
    objectId: int('object_id'),
    nodeRemoteId: text('node_remote_id'),
    objectRemoteId: text('object_remote_id'),
    view: view !== null && /^[A-Za-z0-9_-]+$/.test(view) ? view : null,
    anchor: text('anchor_name'),
  };
}

/** Every <link> of stored XML, in the order of the document. */
export function storedLinks(xml: string): StoredLink[] {
  return (xml.match(/<link\b[^>]*>/g) ?? []).map(linkOf);
}

/**
 * Stored XML as the kernel stores it: a `<link url="...">` (the old fixture form, and what xmlFromHtml() writes)
 * becomes `<link url_id="N">` with the address in the URL table (`urlId` finds or adds its entry).
 */
export function storeLinks(xml: string, urlId: (url: string) => number): string {
  return xml.replace(/<link\b[^>]*>/g, (token) => {
    const url = attribute(token, 'url');
    if (url === undefined || attribute(token, 'url_id') !== undefined) return token;
    return token.replace(/\surl\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, ` url_id="${urlId(url)}"`);
  });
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

/**
 * The HTML of stored rich text, as a site shows it (links keep safe addresses only). `linkHref` gives the address of
 * a link (the mock's RichText.links resolution); without it only the old `url=` and `href` forms have one.
 */
export function htmlFromXml(xml: string, linkHref?: (link: StoredLink) => string | null): string {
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
        const link = linkOf(token);
        const href = (linkHref ? linkHref(link) : link.urlId === null ? safeUrl(link.href) : null) ?? '#';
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
