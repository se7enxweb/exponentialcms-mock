/**
 * Field values per datatype: the form the mock stores, how a friendly value of a fixture becomes it, how the string
 * format of a mutation's FieldInput (the kernel's fromString()) becomes it, its text (search, unmapped fields), and a
 * generated value for a datatype.
 */

import type { ClassFieldInfo } from './classes.js';
import { MockApiError } from './errors.js';
import { looksLikeRichTextXml, storeLinks, textFromXml, xmlFromHtml, xmlFromText } from './richtext.js';
import { isRecord } from './util.js';

export interface StoredImage {
  fileName: string;
  alt: string;
  width: number;
  height: number;
  mimeType: string;
  size: number;
}

export interface StoredFile {
  fileName: string;
  mimeType: string;
  size: number;
}

/** What normalizing needs besides the value: the field and the lookups of relations and tags. */
export interface ValueContext {
  field: ClassFieldInfo;
  /** An object id by id or remote id (null: no such object). */
  resolveObject(ref: number | string): number | null;
  /** A tag id by id or keyword (null: no such tag). */
  resolveTag(ref: number | string): number | null;
  /** The id of an external address in the site's URL table, added when it is not there yet (the kernel's ezurl). */
  urlId(url: string): number;
}

const RICH_TEXT = new Set(['ezxmltext', 'ezrichtext']);
const STRING_LISTS = new Set(['ezkeyword', 'sckenhancedselection', 'ngclasslist']);

function str(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : String(value);
}

function num(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function list(value: unknown): unknown[] {
  if (value === null || value === undefined || value === '') return [];
  return Array.isArray(value) ? value : [value];
}

function mimeOf(fileName: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(fileName)?.[1]?.toLowerCase() ?? '';
  const types: Record<string, string> = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
    pdf: 'application/pdf', mp4: 'video/mp4', mp3: 'audio/mpeg', txt: 'text/plain', zip: 'application/zip',
  };
  return types[ext] ?? 'application/octet-stream';
}

function isoDate(value: unknown, withTime: boolean): string | null {
  if (value === null || value === undefined || value === '') return null;
  let date: Date;
  if (value instanceof Date) {
    date = value;
  } else if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))) {
    date = new Date(Number(value) * 1000);
  } else if (typeof value === 'string') {
    if (!withTime && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    date = new Date(value);
  } else {
    return null;
  }
  if (Number.isNaN(date.getTime())) return null;
  const iso = date.toISOString();
  return withTime ? iso.replace(/\.\d{3}Z$/, '+00:00') : iso.slice(0, 10);
}

/** The empty value of a datatype (a field nobody filled). */
export function emptyValue(datatype: string): unknown {
  switch (datatype) {
    case 'ezselection':
    case 'ezkeyword':
    case 'sckenhancedselection':
    case 'ngclasslist':
    case 'ezauthor':
    case 'ezcountry':
    case 'ezobjectrelationlist':
    case 'eztags':
    case 'ezmultioption':
    case 'ezmultiprice':
    case 'ezenum':
      return [];
    case 'ezsrrating':
      return { average: null, count: 0 };
    default:
      return null;
  }
}

/**
 * The stored form of a value given in a fixture: friendly values (a string for rich text, a file name for an image,
 * a remote id for a relation) or the stored form itself (kept as it is).
 */
export function normalizeValue(raw: unknown, ctx: ValueContext): unknown {
  const datatype = ctx.field.datatype;
  if (raw === undefined || raw === null) {
    return emptyValue(datatype);
  }
  switch (datatype) {
    case 'ezinteger':
      return num(raw) === null ? null : Math.trunc(num(raw) ?? 0);
    case 'ezfloat':
      return num(raw);
    case 'ezboolean':
    case 'ezsubtreesubscription':
      return typeof raw === 'boolean' ? raw : ['1', 'true', 'yes'].includes(String(raw).toLowerCase());
    case 'ezdate':
      return isoDate(raw, false);
    case 'ezdatetime':
      return isoDate(raw, true);
    case 'eztime':
      return typeof raw === 'string' && /^\d{2}:\d{2}(:\d{2})?$/.test(raw) ? (raw.length === 5 ? `${raw}:00` : raw) : null;
    case 'ezxmltext':
    case 'ezrichtext': {
      // links are stored as the kernel stores them: <link url="..."> of a fixture becomes url_id (storeLinks)
      const stored = (xml: string): { xml: string } => ({ xml: storeLinks(xml, (url) => ctx.urlId(url)) });
      if (isRecord(raw) && typeof raw['xml'] === 'string') return stored(raw['xml']);
      if (isRecord(raw) && typeof raw['html'] === 'string') return stored(xmlFromHtml(raw['html']));
      const text = String(raw);
      if (text.trim() === '') return null;
      if (looksLikeRichTextXml(text)) return stored(text);
      return stored(/<[a-z][^>]*>/i.test(text) ? xmlFromHtml(text) : xmlFromText(text));
    }
    case 'ezimage': {
      const value = typeof raw === 'string' ? { fileName: raw } : isRecord(raw) ? raw : {};
      const fileName = str(value['fileName']) ?? 'image.jpg';
      return {
        fileName,
        alt: str(value['alt']) ?? '',
        width: num(value['width']) ?? 1200,
        height: num(value['height']) ?? 800,
        mimeType: str(value['mimeType']) ?? mimeOf(fileName),
        size: num(value['size']) ?? 120_000,
      } satisfies StoredImage;
    }
    case 'ezbinaryfile':
    case 'ezmedia': {
      const value = typeof raw === 'string' ? { fileName: raw } : isRecord(raw) ? raw : {};
      const fileName = str(value['fileName']) ?? 'file.pdf';
      return { fileName, mimeType: str(value['mimeType']) ?? mimeOf(fileName), size: num(value['size']) ?? 48_000 } satisfies StoredFile;
    }
    case 'ezprice': {
      const value = isRecord(raw) ? raw : { price: raw };
      const price = num(value['price']) ?? 0;
      return { price, vatPercent: num(value['vatPercent']) ?? 0, incVat: value['incVat'] !== false };
    }
    case 'ezurl': {
      const value = typeof raw === 'string' ? { url: raw } : isRecord(raw) ? raw : {};
      return { url: str(value['url']) ?? '', text: str(value['text']) ?? '' };
    }
    case 'ezselection':
      return list(raw)
        .map((v) => (typeof v === 'number' ? v : ctx.field.options.find((o) => o.name === String(v))?.id ?? num(v)))
        .filter((v): v is number => typeof v === 'number');
    case 'ezkeyword':
    case 'sckenhancedselection':
    case 'ngclasslist':
      return typeof raw === 'string' ? raw.split(',').map((s) => s.trim()).filter((s) => s !== '') : list(raw).map(String);
    case 'ezauthor':
      return list(raw).map((a) => ({ name: isRecord(a) ? (str(a['name']) ?? '') : String(a) }));
    case 'ezcountry':
      return list(raw).map((c) => (isRecord(c) ? { code: str(c['code']) ?? '', name: str(c['name']) ?? '' } : { code: String(c), name: String(c) }));
    case 'ezobjectrelation': {
      const first = list(raw)[0];
      return first === undefined ? null : ctx.resolveObject(typeof first === 'number' ? first : String(first));
    }
    case 'ezobjectrelationlist':
      return list(raw)
        .map((v) => ctx.resolveObject(typeof v === 'number' ? v : String(v)))
        .filter((v): v is number => v !== null);
    case 'eztags':
      return list(raw)
        .map((v) => ctx.resolveTag(typeof v === 'number' ? v : String(v)))
        .filter((v): v is number => v !== null);
    case 'ezgmaplocation': {
      const value = isRecord(raw) ? raw : {};
      return { latitude: num(value['latitude']), longitude: num(value['longitude']), address: str(value['address']) };
    }
    case 'ezsrrating': {
      const value = isRecord(raw) ? raw : {};
      return { average: num(value['average']), count: num(value['count']) ?? 0 };
    }
    case 'ezmatrix': {
      const value = isRecord(raw) ? raw : {};
      return {
        columns: list(value['columns']).map(String),
        rows: list(value['rows']).map((r) => list(r).map((c) => (c === null ? null : String(c)))),
      };
    }
    case 'xrowmetadata': {
      const value = typeof raw === 'string' ? { title: raw } : isRecord(raw) ? raw : {};
      return {
        title: str(value['title']),
        description: str(value['description']),
        keywords: list(value['keywords']).map(String),
        priority: str(value['priority']),
        change: str(value['change']),
        sitemapUse: typeof value['sitemapUse'] === 'boolean' ? value['sitemapUse'] : null,
        canonicalUrl: str(value['canonicalUrl']),
      };
    }
    case 'ngenhancedlink': {
      if (typeof raw === 'number') return { type: 'internal', url: null, label: null, target: 'link', suffix: null, rel: null, contentId: ctx.resolveObject(raw) };
      const value = typeof raw === 'string' ? { url: raw } : isRecord(raw) ? raw : {};
      const contentRef = value['contentId'] ?? value['content'];
      const contentId = contentRef === undefined || contentRef === null ? null : ctx.resolveObject(typeof contentRef === 'number' ? contentRef : String(contentRef));
      return {
        type: contentId !== null ? 'internal' : 'external',
        url: str(value['url']),
        label: str(value['label']),
        target: str(value['target']) ?? 'link',
        suffix: str(value['suffix']),
        rel: str(value['rel']),
        contentId,
      };
    }
    case 'ezoption': {
      const value = isRecord(raw) ? raw : {};
      return { name: str(value['name']), options: list(value['options']).filter(isRecord).map((o, i) => ({ id: num(o['id']) ?? i + 1, value: str(o['value']), additionalPrice: num(o['additionalPrice']) })) };
    }
    case 'ezmultioption':
      return list(raw).filter(isRecord).map((g) => ({
        name: str(g['name']),
        options: list(g['options']).filter(isRecord).map((o, i) => ({ id: num(o['id']) ?? i + 1, value: str(o['value']), additionalPrice: num(o['additionalPrice']) })),
      }));
    default:
      return typeof raw === 'string' ? raw : isRecord(raw) || Array.isArray(raw) ? JSON.stringify(raw) : String(raw);
  }
}

function bad(field: ClassFieldInfo, message: string): MockApiError {
  return new MockApiError('BAD_USER_INPUT', `The field ${field.identifier}: ${message}`);
}

/** A file of a multipart request, as the mock reads it. */
export interface UploadedFile {
  name: string;
  type: string;
  size: number;
}

/**
 * The stored value of a mutation's FieldInput: the string format of the datatype (the format of the CSV import), and
 * TEXT or HTML for rich text; a file field takes the upload. Wrong input answers BAD_USER_INPUT.
 */
export function valueFromInput(input: { value?: string | null; format?: string | null; upload?: UploadedFile | null }, ctx: ValueContext): unknown {
  const field = ctx.field;
  const value = input.value ?? null;
  const format = input.format ?? 'RAW';
  if (format !== 'RAW' && !RICH_TEXT.has(field.datatype)) {
    throw bad(field, `the format ${format} is only for rich text`);
  }
  switch (field.datatype) {
    case 'ezimage':
    case 'ezbinaryfile':
    case 'ezmedia': {
      if (!input.upload) {
        if (value === null) return emptyValue(field.datatype);
        throw bad(field, 'a file field takes a file of the request (upload), never a value');
      }
      const file = input.upload;
      return field.datatype === 'ezimage'
        ? ({ fileName: safeFileName(file.name), alt: value ?? '', width: 1200, height: 800, mimeType: file.type || mimeOf(file.name), size: file.size } satisfies StoredImage)
        : ({ fileName: safeFileName(file.name), mimeType: file.type || mimeOf(file.name), size: file.size } satisfies StoredFile);
    }
    case 'ezxmltext':
    case 'ezrichtext': {
      if (value === null || value.trim() === '') return null;
      if (format === 'TEXT') return { xml: xmlFromText(value) };
      if (format === 'HTML') return { xml: storeLinks(xmlFromHtml(value), (url) => ctx.urlId(url)) };
      if (!looksLikeRichTextXml(value)) throw bad(field, 'a RAW rich text value is its XML (or send format: TEXT or HTML)');
      return { xml: storeLinks(value, (url) => ctx.urlId(url)) };
    }
    default:
      break;
  }
  if (value === null || value === '') {
    return emptyValue(field.datatype);
  }
  switch (field.datatype) {
    case 'ezinteger':
      if (!/^-?\d+$/.test(value.trim())) throw bad(field, 'an integer is written as digits');
      return Number(value.trim());
    case 'ezfloat':
      if (!Number.isFinite(Number(value))) throw bad(field, 'not a number');
      return Number(value);
    case 'ezboolean':
    case 'ezsubtreesubscription':
      return ['1', 'true'].includes(value.trim().toLowerCase());
    case 'ezdate':
    case 'ezdatetime': {
      const stored = isoDate(value.trim(), field.datatype === 'ezdatetime');
      if (stored === null) throw bad(field, 'a date is written as a Unix time');
      return stored;
    }
    case 'ezselection': {
      const ids: number[] = [];
      for (const part of value.split('|').map((p) => p.trim()).filter((p) => p !== '')) {
        const option = field.options.find((o) => o.name === part) ?? field.options.find((o) => String(o.id) === part);
        if (!option) throw bad(field, `no option ${part}`);
        ids.push(option.id);
      }
      return ids;
    }
    case 'ezkeyword':
    case 'sckenhancedselection':
    case 'ngclasslist':
      return value.split(field.datatype === 'ezkeyword' ? ',' : '|').map((s) => s.trim()).filter((s) => s !== '');
    case 'ezobjectrelation': {
      if (!/^\d+$/.test(value.trim())) throw bad(field, 'a relation is written as an object id');
      const id = ctx.resolveObject(Number(value.trim()));
      if (id === null) throw bad(field, `no content ${value.trim()}`);
      return id;
    }
    case 'ezobjectrelationlist': {
      const ids: number[] = [];
      for (const part of value.split('-').map((p) => p.trim()).filter((p) => p !== '')) {
        if (!/^\d+$/.test(part)) throw bad(field, 'a relation list is written as object ids separated by -');
        const id = ctx.resolveObject(Number(part));
        if (id === null) throw bad(field, `no content ${part}`);
        ids.push(id);
      }
      return ids;
    }
    case 'eztags': {
      const ids: number[] = [];
      for (const part of value.split(/[|,]/).map((p) => p.trim()).filter((p) => p !== '' && !p.startsWith('#'))) {
        const id = ctx.resolveTag(/^\d+$/.test(part) ? Number(part) : part);
        if (id === null) throw bad(field, `no tag ${part}`);
        ids.push(id);
      }
      return ids;
    }
    case 'ezurl': {
      const [url = '', text = ''] = value.split('|');
      return { url, text };
    }
    case 'ezprice': {
      const [price = '0', vat = '0', included = '1'] = value.split('|');
      if (!Number.isFinite(Number(price))) throw bad(field, 'not a price');
      return { price: Number(price), vatPercent: Number(vat) || 0, incVat: included !== '0' };
    }
    case 'ezauthor':
      // authors separated by &, each name|email|id: only the name is kept (no person data in the mock)
      return value.split('&').map((a) => ({ name: a.split('|')[0] ?? '' })).filter((a) => a.name !== '');
    case 'ezgmaplocation': {
      const [latitude, longitude, address = null] = value.split('|');
      return { latitude: num(latitude), longitude: num(longitude), address };
    }
    case 'ngenhancedlink':
      return /^\d+$/.test(value.trim())
        ? { type: 'internal', url: null, label: null, target: 'link', suffix: null, rel: null, contentId: ctx.resolveObject(Number(value.trim())) }
        : { type: 'external', url: value, label: null, target: 'link', suffix: null, rel: null, contentId: null };
    case 'xrowmetadata':
      return { title: value, description: null, keywords: [], priority: null, change: null, sitemapUse: null, canonicalUrl: null };
    default:
      return value;
  }
}

/** A file name with only letters, digits, -, _ and . (as the kernel stores an upload). */
export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'file';
  const clean = base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '');
  return clean === '' ? 'file' : clean;
}

/** The text of a value: what the search finds and what an unmapped field (String) answers. */
export function valueText(datatype: string, value: unknown, optionName?: (id: number) => string | null): string {
  if (value === null || value === undefined) return '';
  if (RICH_TEXT.has(datatype)) return isRecord(value) && typeof value['xml'] === 'string' ? textFromXml(value['xml']) : '';
  if (STRING_LISTS.has(datatype)) return Array.isArray(value) ? value.join(', ') : '';
  switch (datatype) {
    case 'ezselection':
      return Array.isArray(value) ? value.map((id) => (optionName ? optionName(Number(id)) : String(id)) ?? '').join(', ') : '';
    case 'ezimage':
    case 'ezbinaryfile':
    case 'ezmedia':
      return isRecord(value) ? String(value['fileName'] ?? '') : '';
    case 'ezurl':
      return isRecord(value) ? String(value['url'] ?? '') : '';
    case 'ezauthor':
      return Array.isArray(value) ? value.map((a) => (isRecord(a) ? String(a['name'] ?? '') : '')).join(', ') : '';
    case 'ezobjectrelationlist':
    case 'eztags':
      return Array.isArray(value) ? value.join('-') : '';
    case 'ezboolean':
    case 'ezsubtreesubscription':
      return value === true ? '1' : '0';
    default:
      return typeof value === 'string' || typeof value === 'number' ? String(value) : isRecord(value) || Array.isArray(value) ? JSON.stringify(value) : '';
  }
}

/** Whether a stored value is empty (a required field without one refuses a new object). */
export function isEmptyValue(value: unknown): boolean {
  return value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
}
