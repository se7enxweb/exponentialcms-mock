/**
 * Generated content: a deterministic tree of content for every class of a summary (`contentClasses`, or
 * `exp:graphql:schema --format=summary`), with sensible values per datatype. The same seed gives the same site.
 *
 *   const site = generateContent(summary, { seed: 7, perClass: 3 });
 *   const mock = createMockServer({ schema: sdl, classes: summary, site });
 */

import { classesFromSummary, type ClassFieldInfo, type ClassInfo } from './classes.js';
import { mockSite, type MockSiteOptions } from './site.js';
import type { MockNode, MockObject, MockSiteData, MockTag } from './types.js';
import { xmlFromHtml } from './richtext.js';
import { isoTime, seededRandom, slugify } from './util.js';

/**
 * The options of generateContent: the seed, how many objects per class, languages, which classes, the first
 * publication time and the site's options.
 *
 * @example
 * ```ts
 * import { generateContent, type GenerateOptions } from '@exponentialcms/mock';
 *
 * const options: GenerateOptions = { seed: 7, perClass: 5, languages: ['eng-GB', 'ger-DE'], classes: ['folder', 'article'] };
 * const site = generateContent({ contentClasses: [] }, options);
 * ```
 */
export interface GenerateOptions {
  /** The seed of the random values (default 1). */
  seed?: number;
  /** How many objects of each class (default 3). */
  perClass?: number;
  /** Content languages; every second object gets a translation into the second and later ones (default eng-GB). */
  languages?: string[];
  /** Only these class identifiers (default: every class but user and user_group). */
  classes?: string[];
  /** The first publication time (default 2026-01-01T10:00:00+00:00). */
  start?: string;
  /** Options of the site (sections, users, root name). */
  site?: Omit<MockSiteOptions, 'languages' | 'start'>;
}

const WORDS = (
  'harbour garden river morning light stone bread coffee mountain story season market winter summer forest coast ' +
  'city bridge music journey kitchen recipe training habit lesson project design network library window evening ' +
  'island planet signal pattern colour paper bicycle festival orchard meadow lantern compass'
).split(' ');

type Random = () => number;

function pick<T>(random: Random, items: readonly T[]): T {
  const item = items[Math.floor(random() * items.length)];
  if (item === undefined) throw new Error('pick from an empty list');
  return item;
}

function words(random: Random, count: number): string {
  return Array.from({ length: count }, () => pick(random, WORDS)).join(' ');
}

function title(random: Random, count: number): string {
  const text = words(random, count);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function sentence(random: Random): string {
  return `${title(random, 6 + Math.floor(random() * 6))}.`;
}

function richText(random: Random, paragraphs: number): { xml: string } {
  const parts = Array.from({ length: paragraphs }, (_, i) => (i === 0 ? `<p>${sentence(random)} <strong>${words(random, 2)}</strong> ${sentence(random)}</p>` : `<p>${sentence(random)} ${sentence(random)}</p>`));
  return { xml: xmlFromHtml(parts.join('')) };
}

/** A generated value of a field (relations are filled in a second pass). */
function generateValue(field: ClassFieldInfo, random: Random, n: number, base: number, nameText: string): unknown {
  const id = field.identifier;
  switch (field.datatype) {
    case 'ezstring':
      return id === 'name' || id === 'title' || id === 'short_name' || id === 'teaser_title' || id === 'short_title' ? nameText : title(random, 2 + Math.floor(random() * 3));
    case 'eztext':
      return `${sentence(random)} ${sentence(random)}`;
    case 'ezemail':
      return `contact${n}@example.com`;
    case 'ezisbn':
      return '978-3-16-148410-0';
    case 'ezinteger':
      return Math.floor(random() * 100);
    case 'ezfloat':
      return Math.round(random() * 10000) / 100;
    case 'ezboolean':
      return random() < 0.5;
    case 'ezdate':
      return isoTime(new Date(base + n * 86_400_000)).slice(0, 10);
    case 'ezdatetime':
      return isoTime(new Date(base + n * 86_400_000 + 3_600_000));
    case 'eztime':
      return `${String(8 + (n % 10)).padStart(2, '0')}:30:00`;
    case 'ezxmltext':
    case 'ezrichtext':
      return richText(random, /intro|teaser|summary|short|caption/.test(id) ? 1 : 3);
    case 'ezimage': {
      const width = pick(random, [1200, 1600, 1920]);
      return { fileName: `${slugify(nameText)}.jpg`, alt: nameText, width, height: Math.round((width * 3) / 4), mimeType: 'image/jpeg', size: 80_000 + Math.floor(random() * 400_000) };
    }
    case 'ezbinaryfile':
      return { fileName: `${slugify(nameText)}.pdf`, mimeType: 'application/pdf', size: 20_000 + Math.floor(random() * 900_000) };
    case 'ezmedia':
      return { fileName: `${slugify(nameText)}.mp4`, mimeType: 'video/mp4', size: 2_000_000 + Math.floor(random() * 9_000_000) };
    case 'ezprice':
      return { price: Math.round(random() * 20000) / 100, vatPercent: 25, incVat: true };
    case 'ezurl':
      return { url: `https://www.example.com/${slugify(words(random, 2))}`, text: title(random, 2) };
    case 'ezselection':
      return field.options.length > 0 ? [pick(random, field.options).id] : [];
    case 'ezkeyword':
      return Array.from(new Set([pick(random, WORDS), pick(random, WORDS), pick(random, WORDS)]));
    case 'sckenhancedselection':
      return [slugify(pick(random, WORDS))];
    case 'ngclasslist':
      return ['article'];
    case 'ezauthor':
      return [{ name: `Author ${n}` }];
    case 'ezcountry':
      return [pick(random, [{ code: 'NO', name: 'Norway' }, { code: 'DE', name: 'Germany' }, { code: 'US', name: 'United States' }])];
    case 'ezgmaplocation':
      return { latitude: Math.round((59 + random()) * 10000) / 10000, longitude: Math.round((10 + random()) * 10000) / 10000, address: `${title(random, 2)} ${n}` };
    case 'ezsrrating': {
      const count = Math.floor(random() * 20);
      return { average: count === 0 ? null : Math.round((1 + random() * 4) * 10) / 10, count };
    }
    case 'ezmatrix':
      return { columns: ['Name', 'Value'], rows: [[title(random, 1), String(n)], [title(random, 1), String(n + 1)]] };
    case 'xrowmetadata':
      return { title: nameText, description: sentence(random), keywords: [pick(random, WORDS)], priority: '0.5', change: 'weekly', sitemapUse: true, canonicalUrl: null };
    case 'ngenhancedlink':
      return { type: 'external', url: `https://www.example.com/${slugify(words(random, 1))}`, label: title(random, 2), target: 'link', suffix: null, rel: null, contentId: null };
    case 'ezoption':
      return { name: 'Size', options: [{ id: 1, value: 'Small', additionalPrice: 0 }, { id: 2, value: 'Large', additionalPrice: 5 }] };
    case 'ezmultioption':
      return [{ name: 'Colour', options: [{ id: 1, value: 'Red', additionalPrice: 0 }, { id: 2, value: 'Blue', additionalPrice: 0 }] }];
    case 'ezsubtreesubscription':
      return false;
    case 'ezobjectrelation':
    case 'ezobjectrelationlist':
    case 'eztags':
      return undefined;
    default:
      return words(random, 3);
  }
}

/**
 * A site with `perClass` objects of each class: containers below the root (some nested), the other classes spread
 * below the containers, relations to earlier objects (images for image relations), tags when a class has an eztags
 * field, and translations when more than one language is given:
 *
 *   const site = generateContent(summary, { seed: 7, perClass: 3, languages: ['eng-GB', 'ger-DE'] });
 *
 * @example
 * ```ts
 * import { readFile } from 'node:fs/promises';
 * import { createMockServer, generateContent } from '@exponentialcms/mock';
 *
 * // exp:graphql:schema --format=summary of your site, and its exported SDL
 * const summary: unknown = JSON.parse(await readFile('summary.json', 'utf8'));
 * const schema = await readFile('schema.graphql', 'utf8');
 * const mock = createMockServer({ schema, classes: summary, site: generateContent(summary, { seed: 7, perClass: 3 }) });
 * ```
 */
export function generateContent(summary: unknown, options: GenerateOptions = {}): MockSiteData {
  const { classes } = classesFromSummary(summary);
  const random = seededRandom(options.seed ?? 1);
  const perClass = Math.max(0, Math.floor(options.perClass ?? 3));
  const languages = options.languages ?? ['eng-GB'];
  const main = languages[0] ?? 'eng-GB';
  const base = Date.parse(options.start ?? '2026-01-01T10:00:00Z');
  const wanted = options.classes ? new Set(options.classes) : undefined;
  const chosen = classes.filter((c) => (wanted ? wanted.has(c.identifier) : c.identifier !== 'user' && c.identifier !== 'user_group'));
  const data = mockSite({ ...(options.site ?? {}), languages, start: options.start ?? '2026-01-01T10:00:00Z' }).build();
  const root = data.objects.find((o) => o.id === 1);
  const folder = classes.find((c) => c.identifier === 'folder');
  if (root && !folder) {
    // the root is a folder: without one in the summary, it becomes the first container (or the first class)
    root.classIdentifier = (classes.find((c) => c.container) ?? classes[0])?.identifier ?? 'folder';
  }

  const needsTags = chosen.some((c) => c.fields.some((f) => f.datatype === 'eztags'));
  if (needsTags) {
    let id = 1;
    for (const top of ['Topics', 'Places', 'Formats']) {
      const parent: MockTag = { id: id++, keyword: top, parentId: 0, remoteId: `mock-tag-${id - 1}`, mainTagId: 0 };
      data.tags.push(parent);
      for (let i = 0; i < 3; i++) {
        data.tags.push({ id, keyword: title(random, 1), parentId: parent.id, remoteId: `mock-tag-${id}`, mainTagId: 0 });
        id++;
      }
    }
  }

  let nextObject = 50;
  let nextNode = 60;
  let n = 0;
  const containers: MockNode[] = [];
  const created: { object: MockObject; info: ClassInfo }[] = [];
  const place = (info: ClassInfo, parentId: number): MockNode => {
    n++;
    const nameText = title(random, 2 + (n % 3));
    const fields: Record<string, unknown> = {};
    for (const field of info.fields) {
      fields[field.identifier] = generateValue(field, random, n, base, nameText);
    }
    const published = isoTime(new Date(base + n * 3_600_000));
    const translations: MockObject['versions'][number]['translations'] = { [main]: { name: nameText, fields } };
    if (n % 2 === 0) {
      for (const code of languages.slice(1)) {
        const translated: Record<string, unknown> = { ...fields };
        for (const field of info.fields) {
          if (field.translatable && field.datatype === 'ezstring' && typeof fields[field.identifier] === 'string') {
            translated[field.identifier] = `${String(fields[field.identifier])} (${code})`;
          }
        }
        translations[code] = { name: `${nameText} (${code})`, fields: translated };
      }
    }
    const object: MockObject = {
      id: nextObject++,
      remoteId: `mock-${info.identifier}-${n}`,
      classIdentifier: info.identifier,
      sectionId: 1,
      ownerId: 14,
      mainLanguage: main,
      alwaysAvailable: true,
      published,
      modified: published,
      currentVersion: 1,
      versions: [{ version: 1, status: 'published', language: main, creatorId: 14, created: published, translations }],
      states: { ez_lock: 'not_locked' },
      trash: null,
    };
    const node: MockNode = { id: nextNode++, remoteId: `mock-node-${info.identifier}-${n}`, parentId, objectId: object.id, priority: n, hidden: false, sortField: 'PATH', sortOrder: 'ASC', segment: '' };
    data.objects.push(object);
    data.nodes.push(node);
    created.push({ object, info });
    return node;
  };

  for (const info of chosen.filter((c) => c.container)) {
    for (let i = 0; i < perClass; i++) {
      const previous = containers[containers.length - 1];
      const parentId = i % 3 === 2 && previous ? previous.id : 2;
      containers.push(place(info, parentId));
    }
  }
  let spread = 0;
  for (const info of chosen.filter((c) => !c.container)) {
    for (let i = 0; i < perClass; i++) {
      const parent = containers.length > 0 ? containers[spread++ % containers.length] : undefined;
      place(info, parent?.id ?? 2);
    }
  }

  // relations and tags, now that every object exists
  const images = created.filter((c) => c.info.fields.some((f) => f.datatype === 'ezimage')).map((c) => c.object.id);
  const all = created.map((c) => c.object.id);
  for (const { object, info } of created) {
    for (const version of object.versions) {
      for (const translation of Object.values(version.translations)) {
        for (const field of info.fields) {
          const others = (/image|photo|picture|logo|media/.test(field.identifier) && images.length > 0 ? images : all).filter((id) => id !== object.id);
          if (field.datatype === 'ezobjectrelation') {
            translation.fields[field.identifier] = others.length > 0 ? pick(random, others) : null;
          } else if (field.datatype === 'ezobjectrelationlist') {
            translation.fields[field.identifier] = others.length > 0 ? Array.from(new Set([pick(random, others), pick(random, others)])) : [];
          } else if (field.datatype === 'eztags') {
            const leaves = data.tags.filter((t) => t.parentId !== 0);
            translation.fields[field.identifier] = leaves.length > 0 ? Array.from(new Set([pick(random, leaves).id, pick(random, leaves).id])) : [];
          }
        }
      }
    }
  }
  return data;
}
