/**
 * The content classes the mock knows: which class a type of the schema stands for, which attribute a field is, its
 * datatype and its options. They come from a summary (the root query `contentClasses`, or
 * `exp:graphql:schema --format=summary`), or, without one, from the descriptions of the schema itself
 * ("Folder (class folder)", "Title: Article title (ezstring)").
 */

import { isInterfaceType, isObjectType, type GraphQLSchema } from 'graphql';
import { isRecord } from './util.js';

/**
 * A field (class attribute) of a content class: its identifier, schema field name, datatype, flags, options and
 * constraints.
 *
 * @example
 * ```ts
 * import type { ClassFieldInfo } from '@exponentialcms/mock';
 *
 * const title: ClassFieldInfo | undefined = mock.classes.find((c) => c.identifier === 'article')?.fields.find((f) => f.identifier === 'title');
 * console.log(title?.datatype, title?.required); // ezstring true
 * ```
 */
export interface ClassFieldInfo {
  /** The attribute identifier (what a mutation's FieldInput names). */
  identifier: string;
  /** The name of the field in the schema (name_field for the attribute name). */
  fieldName: string;
  name: string;
  description: string;
  datatype: string;
  graphqlType: string | null;
  mapped: boolean;
  required: boolean;
  translatable: boolean;
  searchable: boolean;
  options: { id: number; name: string | null }[];
  /** Proposed kernel piece: the attribute collects information (is_information_collector). */
  informationCollector: boolean;
  /** Proposed kernel piece: the limits its value must keep, as the class sets them. */
  constraints: FieldConstraints;
}

/**
 * Proposed kernel piece: the limits of a field's value (ContentClassField.constraints).
 *
 * @example
 * ```ts
 * import type { FieldConstraints } from '@exponentialcms/mock';
 *
 * const constraints: FieldConstraints | undefined = mock.classes.find((c) => c.identifier === 'feedback_form')?.fields[0]?.constraints;
 * console.log(constraints?.maxLength);
 * ```
 */
export interface FieldConstraints {
  /** The most characters (ezstring), or null. */
  maxLength: number | null;
  /** The smallest and largest number allowed, inclusive (ezinteger), or null. */
  minValue: number | null;
  maxValue: number | null;
  /** Several options may be chosen (ezselection, ezcountry). */
  multiple: boolean;
  /** The default value in the format of CollectionFieldInput, or null. */
  defaultValue: string | null;
}

/** No limits. */
export function noConstraints(): FieldConstraints {
  return { maxLength: null, minValue: null, maxValue: null, multiple: false, defaultValue: null };
}

/**
 * A content class as the mock knows it: its id, identifier, schema type, name and fields.
 *
 * @example
 * ```ts
 * import type { ClassInfo } from '@exponentialcms/mock';
 *
 * const article: ClassInfo | undefined = mock.classes.find((c) => c.identifier === 'article');
 * console.log(article?.typeName, article?.fields.length);
 * ```
 */
export interface ClassInfo {
  /** The class id (the cache tag ct<id>). */
  id: number;
  identifier: string;
  /** The type of the class in the schema. */
  typeName: string;
  name: string;
  description: string;
  container: boolean;
  fields: ClassFieldInfo[];
}

/** The class ids of a fresh installation, so ct<id> tags look as they do on a real site. */
const KNOWN_CLASS_IDS: Record<string, number> = { folder: 1, article: 2, user_group: 3, user: 4, image: 5, link: 6, file: 12, comment: 13 };

/** Attributes a new object of the default classes needs. */
const KNOWN_REQUIRED = new Set([
  'folder/name', 'article/title', 'image/name', 'user/first_name', 'user/last_name',
  'feedback_form/name', 'feedback_form/sender_name', 'feedback_form/subject', 'feedback_form/message', 'feedback_form/email',
]);

/** The collector attributes of the stock classes (feedback_form of a fresh installation). */
const KNOWN_COLLECTORS = new Set(['feedback_form/sender_name', 'feedback_form/subject', 'feedback_form/message', 'feedback_form/email']);

const CONTAINER_NAMES = /(^|_)(folder|frontpage|landing_page|category|container|blog|forum|forums|gallery|topic|calendar|root|system|list|manual|section|article)($|_)/;

/** The fields of the interface Content: a class attribute of the same name gets the suffix _field. */
export function contentInterfaceFields(schema: GraphQLSchema): Set<string> {
  const content = schema.getType('Content');
  return new Set(isInterfaceType(content) ? Object.keys(content.getFields()) : []);
}

function parseDescription(text: string | null | undefined): { name: string; description: string; tail: string | undefined } {
  const raw = (text ?? '').trim();
  const tail = /\(([^()]*)\)\s*$/.exec(raw);
  const head = tail ? raw.slice(0, tail.index).trim() : raw;
  const colon = head.indexOf(': ');
  return colon >= 0
    ? { name: head.slice(0, colon), description: head.slice(colon + 2), tail: tail?.[1] }
    : { name: head, description: '', tail: tail?.[1] };
}

/**
 * The classes of a schema, read from the descriptions of its types and fields:
 *
 *   const classes = classesFromSchema(buildSchema(sdl));  // [{ identifier: 'folder', fields: [{ identifier: 'name', fieldName: 'name_field', ... }] }]
 *
 * @example
 * ```ts
 * import { buildSchema } from 'graphql';
 * import { classesFromSchema, DEFAULT_SCHEMA } from '@exponentialcms/mock';
 *
 * const classes = classesFromSchema(buildSchema(DEFAULT_SCHEMA));
 * console.log(classes.map((c) => c.identifier)); // ['folder', 'article', 'image', 'user', 'feedback_form', ...]
 * ```
 */
export function classesFromSchema(schema: GraphQLSchema): ClassInfo[] {
  const shared = contentInterfaceFields(schema);
  const out: ClassInfo[] = [];
  for (const type of Object.values(schema.getTypeMap())) {
    if (!isObjectType(type) || !type.getInterfaces().some((i) => i.name === 'Content')) {
      continue;
    }
    const described = parseDescription(type.description);
    const identifier = described.tail?.startsWith('class ') ? described.tail.slice(6).trim() : type.name;
    const fields: ClassFieldInfo[] = [];
    for (const field of Object.values(type.getFields())) {
      if (shared.has(field.name)) {
        continue;
      }
      const about = parseDescription(field.description);
      const base = field.name.endsWith('_field') ? field.name.slice(0, -6) : '';
      const attribute = base !== '' && shared.has(base) ? base : field.name;
      const datatype = about.tail && /^[a-z0-9_]+$/.test(about.tail) ? about.tail : 'ezstring';
      const graphqlType = field.type.toString();
      fields.push({
        identifier: attribute,
        fieldName: field.name,
        name: about.name || attribute,
        description: about.description,
        datatype,
        graphqlType,
        mapped: graphqlType !== 'String' || STRING_DATATYPES.has(datatype),
        required: KNOWN_REQUIRED.has(`${identifier}/${attribute}`),
        translatable: true,
        searchable: true,
        options: [],
        informationCollector: KNOWN_COLLECTORS.has(`${identifier}/${attribute}`),
        constraints: noConstraints(),
      });
    }
    out.push({
      id: 0,
      identifier,
      typeName: type.name,
      name: described.name || identifier,
      description: described.description,
      container: CONTAINER_NAMES.test(identifier) && identifier !== 'image',
      fields,
    });
  }
  return numberClasses(out);
}

/** Datatypes the kernel maps to a String of their own (the others answered as String are "not mapped"). */
export const STRING_DATATYPES = new Set(['ezstring', 'eztext', 'ezemail', 'ezisbn', 'ezidentifier', 'ezdate', 'ezdatetime', 'eztime', 'ezproductcategory']);

function numberClasses(classes: ClassInfo[]): ClassInfo[] {
  let next = Math.max(100, ...classes.map((c) => KNOWN_CLASS_IDS[c.identifier] ?? 0)) + 1;
  for (const info of classes) {
    info.id = info.id > 0 ? info.id : (KNOWN_CLASS_IDS[info.identifier] ?? next++);
  }
  return classes;
}

function text(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function constraintsOf(value: unknown): FieldConstraints {
  if (!isRecord(value)) return noConstraints();
  const maxLength = numberOrNull(value['maxLength']);
  return {
    maxLength: maxLength !== null && maxLength > 0 ? Math.floor(maxLength) : null,
    minValue: numberOrNull(value['minValue']),
    maxValue: numberOrNull(value['maxValue']),
    multiple: flag(value['multiple'], false),
    defaultValue: typeof value['defaultValue'] === 'string' ? value['defaultValue'] : null,
  };
}

/**
 * Reads a summary of the classes: the answer of `contentClasses` (`{ contentClasses: [...] }`, also inside `data`), or
 * `exp:graphql:schema --format=summary` (`{ classes: [{ identifier, type, fields: [{ attribute, field, ... }] }] }`):
 *
 *   const { classes, schemaHash } = classesFromSummary(JSON.parse(await readFile('summary.json', 'utf8')));
 *
 * @example
 * ```ts
 * import { readFile } from 'node:fs/promises';
 * import { classesFromSummary } from '@exponentialcms/mock';
 *
 * const { classes, schemaHash } = classesFromSummary(JSON.parse(await readFile('summary.json', 'utf8')));
 * ```
 */
export function classesFromSummary(input: unknown): { classes: ClassInfo[]; schemaHash: string | undefined } {
  const root = isRecord(input) && isRecord(input['data']) ? input['data'] : input;
  if (!isRecord(root)) {
    throw new TypeError('The class summary is not an object');
  }
  const raw = Array.isArray(root['contentClasses']) ? root['contentClasses'] : root['classes'];
  if (!Array.isArray(raw)) {
    throw new TypeError('The class summary has no contentClasses (or classes)');
  }
  const classes = raw.map((entry, i): ClassInfo => {
    if (!isRecord(entry) || typeof entry['identifier'] !== 'string') {
      throw new TypeError(`Class ${i} of the summary has no identifier`);
    }
    const identifier = entry['identifier'];
    const fields = (Array.isArray(entry['fields']) ? entry['fields'] : []).map((f, j): ClassFieldInfo => {
      if (!isRecord(f)) {
        throw new TypeError(`Field ${j} of ${identifier} is not an object`);
      }
      const attribute = text(f['identifier'], text(f['attribute']));
      if (attribute === '') {
        throw new TypeError(`Field ${j} of ${identifier} has no identifier`);
      }
      const graphqlType = typeof f['graphqlType'] === 'string' ? f['graphqlType'] : null;
      const datatype = text(f['datatype'], 'ezstring');
      return {
        identifier: attribute,
        fieldName: text(f['fieldName'], text(f['field'], attribute)),
        name: text(f['name'], attribute),
        description: text(f['description']),
        datatype,
        graphqlType,
        mapped: flag(f['mapped'], graphqlType !== 'String' || STRING_DATATYPES.has(datatype)),
        required: flag(f['required'], false),
        translatable: flag(f['translatable'], true),
        searchable: flag(f['searchable'], true),
        options: (Array.isArray(f['options']) ? f['options'] : [])
          .filter(isRecord)
          .map((o) => ({ id: typeof o['id'] === 'number' ? o['id'] : 0, name: typeof o['name'] === 'string' ? o['name'] : null })),
        informationCollector: flag(f['informationCollector'], flag(f['information_collector'], false)),
        constraints: constraintsOf(f['constraints']),
      };
    });
    return {
      id: typeof entry['id'] === 'number' ? entry['id'] : 0,
      identifier,
      typeName: text(entry['typeName'], text(entry['type'], identifier)),
      name: text(entry['name'], identifier),
      description: text(entry['description']),
      container: flag(entry['container'], false),
      fields,
    };
  });
  return { classes: numberClasses(classes), schemaHash: typeof root['schemaHash'] === 'string' ? root['schemaHash'] : undefined };
}

/**
 * The classes of a schema with what a summary adds: the summary's facts win for the classes it describes, and only
 * classes with a type in the schema are kept.
 */
export function mergeClasses(schema: GraphQLSchema, summary: ClassInfo[] | undefined): ClassInfo[] {
  const fromSchema = classesFromSchema(schema);
  if (!summary) {
    return fromSchema;
  }
  const byType = new Map(summary.map((c) => [c.typeName, c]));
  return fromSchema.map((c) => {
    const described = byType.get(c.typeName);
    if (!described) {
      return c;
    }
    // the summary's fields, in its order, for the fields the type has
    const typeFields = new Set(c.fields.map((f) => f.fieldName));
    return { ...described, id: described.id > 0 ? described.id : c.id, fields: described.fields.filter((f) => typeFields.has(f.fieldName)) };
  });
}
