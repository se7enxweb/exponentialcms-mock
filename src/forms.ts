/**
 * The feature set `forms` of the API contract (Exponential 6.0.15 or later, switched on by `rest.ini
 * [ApiOperationSettings] EnabledSetList[]=forms`; operations of @exponentialcms/api):
 *
 *   GET  /api/content/v1/forms/forms/{nodeId}               forms.definition  (formsDefinition)
 *   POST /api/content/v1/forms/forms/{nodeId}/submissions   forms.submit      (formsSubmit)
 *   GET  /api/content/v1/forms/forms/{nodeId}/submissions   forms.submissions (formsSubmissions)
 *
 * Switched on by the server option `forms` (the kernel: `[ApiOperationSettings] EnabledSetList[]=forms`). It follows
 * the kernel's order: a readable, published form at the node (404 `not_found` otherwise); the fields graphql.ini
 * HiddenFieldList[] and HiddenDatatypeList[] hide are never in the definition, and a required one among them makes the
 * form `apiSubmittable: false`, which formsSubmit answers with 409 `not_api_submittable`; anonymous submissions only
 * where collect.ini allows them (401 `unauthorized`); a value for a field the definition does not offer (a hidden one
 * too) is 422 `unknown_field` with `errors[]` (`field`, `message`), before anything is stored;
 * `unique` handling answers 409 `already_submitted` the second time; every datatype validates its value (422 `invalid`
 * with `errors[]`: `field` and the datatype's message, never the value). Mutations need the scope `edit`: a public read
 * key or a key without it is refused (403 `forbidden`); an anonymous request without a key may submit.
 *
 * The submissions are stored in the list mock.collections() reads, beside those of submitCollection.
 */

import { canRead, classOf, type MockContext } from './context.js';
import { anonymousAllowed, collectionsOf, storeSubmission, userDataOf, validateCollectedValue, type MockCollectionOptions } from './collections.js';
import type { ClassFieldInfo } from './classes.js';
import type { MockKey } from './types.js';

/**
 * A collector field a class has besides those the schema shows (a field graphql.ini hides is not in the site's exported schema).
 *
 * @example
 * ```ts
 * import { createMockServer, type MockFormFieldSpec } from '@exponentialcms/mock';
 *
 * const recipient: MockFormFieldSpec = { identifier: 'recipient', type: 'ezemail' };
 * const mock = createMockServer({ forms: { fields: { feedback_form: [recipient] }, hiddenFields: ['feedback_form/recipient'] } });
 * ```
 */
export interface MockFormFieldSpec {
  identifier: string;
  name?: string;
  /** The datatype: ezstring, eztext, ezemail, ezinteger, ezfloat, ezboolean, ezoption, or another (then supported: false). */
  type: string;
  required?: boolean;
  /** The choices of an ezoption field. */
  choices?: { id: number; value: string }[];
}

/**
 * The settings of the feature set forms.
 *
 * @example
 * ```ts
 * import { createMockServer, mockSite, type MockFormsOptions } from '@exponentialcms/mock';
 *
 * const forms: MockFormsOptions = { hiddenFields: ['feedback_form/recipient'], sendEmail: ['feedback'], readers: [14] };
 * const mock = createMockServer({ site: mockSite().content('feedback_form', { name: 'Contact' }), forms });
 * ```
 */
export interface MockFormsOptions {
  /** graphql.ini HiddenFieldList[]: `<class>/<attribute>` or `*\/<attribute>` (default none). Change it in a test through mock.forms. */
  hiddenFields?: string[];
  /** graphql.ini HiddenDatatypeList[] (default ezuser, ezpassword). */
  hiddenDatatypes?: string[];
  /** Collector fields per class identifier besides the schema's (e.g. a recipient address the site hides). */
  fields?: Record<string, MockFormFieldSpec[]>;
  /** collect.ini TypeList: class identifier => collector type (default feedback for feedback_form, else form). */
  collectorTypes?: Record<string, string>;
  /** collect.ini [EmailSettings] SendEmailList[]: the collector types whose mail goes out (default feedback). */
  sendEmail?: string[];
  /** Users with infocollector/read, who may list the submissions (default [14], the administrator). */
  readers?: number[];
}

/**
 * The settings in use, with defaults filled in; the arrays may be changed by a test (mock.forms).
 *
 * @example
 * ```ts
 * mock.forms?.hiddenFields.push('feedback_form/email'); // a required field hidden: apiSubmittable false, formsSubmit 409
 * mock.forms?.refuseNext.push('email'); // the next formsSubmit only: 422 unknown_field
 * ```
 */
export interface MockFormsSettings {
  hiddenFields: string[];
  hiddenDatatypes: string[];
  /**
   * Field identifiers the next formsSubmit refuses with 422 `unknown_field` (emptied by that submission): a field the
   * site stopped offering between an app's read of the definition and the submission, so an app's handling of the
   * answer can be tested end to end. Push to it in a test (mock.forms.refuseNext).
   */
  refuseNext: string[];
  fields: Record<string, MockFormFieldSpec[]>;
  collectorTypes: Record<string, string>;
  sendEmail: string[];
  readers: number[];
}

/**
 * The datatypes formsSubmit fills (expInfoCollectionForm::POST_NAMES).
 *
 * @example
 * ```ts
 * import { FORMS_SUPPORTED_DATATYPES } from '@exponentialcms/mock';
 *
 * console.log(FORMS_SUPPORTED_DATATYPES.has('ezemail'), FORMS_SUPPORTED_DATATYPES.has('ezbinaryfile')); // true false
 * ```
 */
export const FORMS_SUPPORTED_DATATYPES: ReadonlySet<string> = new Set(['ezstring', 'eztext', 'ezemail', 'ezinteger', 'ezfloat', 'ezboolean', 'ezoption']);

const PATH = /^\/api\/content\/v1\/forms\/forms\/([^/]+)(\/submissions)?$/;

/** A form field as the definition answers it. */
interface FormField {
  identifier: string;
  name: string;
  type: string;
  required: boolean;
  supported: boolean;
  choices: { id: number; value: string }[];
}

/** An answer of the set: a status, a JSON body and headers. */
export interface FormsAnswer {
  status: number;
  body: unknown;
  headers: Record<string, string>;
}

export function formsSettings(options: MockFormsOptions): MockFormsSettings {
  return {
    hiddenFields: [...(options.hiddenFields ?? [])],
    hiddenDatatypes: [...(options.hiddenDatatypes ?? ['ezuser', 'ezpassword'])],
    refuseNext: [],
    fields: Object.fromEntries(Object.entries(options.fields ?? {}).map(([k, v]) => [k, v.map((f) => ({ ...f }))])),
    collectorTypes: { feedback_form: 'feedback', ...(options.collectorTypes ?? {}) },
    sendEmail: [...(options.sendEmail ?? ['feedback'])],
    readers: [...(options.readers ?? [14])],
  };
}

/** A problem document (RFC 9457) as expApiProblem::document() writes it. */
export function problem(status: number, code: string, detail: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}): FormsAnswer {
  const title = code.charAt(0).toUpperCase() + code.slice(1).replace(/_/g, ' ');
  return { status, body: { type: `urn:exponential:problem:${code}`, title, status, detail, code, ...extra }, headers: { 'Content-Type': 'application/problem+json', ...headers } };
}

function ok(body: unknown, tags: string[] = []): FormsAnswer {
  return { status: 200, body, headers: { 'Content-Type': 'application/json; charset=UTF-8', ...(tags.length ? { 'X-Exponential-Cache-Tags': tags.join(' ') } : {}) } };
}

/** Whether a path is one of the set (handle() answers it). */
export function handlesForms(path: string): boolean {
  return PATH.test(path);
}

function fieldShown(settings: MockFormsSettings, classIdentifier: string, field: FormField): boolean {
  if (settings.hiddenDatatypes.includes(field.type)) return false;
  return !settings.hiddenFields.includes(`${classIdentifier}/${field.identifier}`) && !settings.hiddenFields.includes(`*/${field.identifier}`);
}

function fromClassField(f: ClassFieldInfo): FormField {
  const choices = f.datatype === 'ezoption' ? f.options.map((o) => ({ id: o.id, value: o.name ?? '' })) : [];
  return { identifier: f.identifier, name: f.name, type: f.datatype, required: f.required, supported: FORMS_SUPPORTED_DATATYPES.has(f.datatype), choices };
}

/** Every collector field of a class (expInfoCollectionForm::formFields()), hidden ones too. */
function formFields(settings: MockFormsSettings, classIdentifier: string, info: { fields: ClassFieldInfo[] }): FormField[] {
  const fields = info.fields.filter((f) => f.informationCollector).map(fromClassField);
  for (const spec of settings.fields[classIdentifier] ?? []) {
    if (fields.some((f) => f.identifier === spec.identifier)) continue;
    fields.push({
      identifier: spec.identifier,
      name: spec.name ?? spec.identifier,
      type: spec.type,
      required: spec.required ?? false,
      supported: FORMS_SUPPORTED_DATATYPES.has(spec.type),
      choices: (spec.choices ?? []).map((c) => ({ ...c })),
    });
  }
  return fields;
}

/**
 * The JSON Schema of a submission (expApiFormOperations::submissionSchema()).
 *
 * @example
 * ```ts
 * import { submissionSchema } from '@exponentialcms/mock';
 *
 * const schema = submissionSchema([
 *   { identifier: 'email', name: 'E-mail', type: 'ezemail', required: true, supported: true, choices: [] },
 * ]);
 * console.log(schema['required']); // ['email']
 * ```
 */
export function submissionSchema(fields: FormField[]): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const field of fields) {
    if (!field.supported) continue;
    let schema: Record<string, unknown>;
    switch (field.type) {
      case 'ezemail':
        schema = { type: 'string', format: 'email' };
        break;
      case 'ezinteger':
        schema = { type: 'integer' };
        break;
      case 'ezfloat':
        schema = { type: 'number' };
        break;
      case 'ezboolean':
        schema = { type: 'boolean' };
        break;
      case 'ezoption':
        schema = { type: 'integer', enum: field.choices.map((c) => c.id) };
        break;
      default:
        schema = { type: 'string' };
    }
    schema['title'] = field.name;
    properties[field.identifier] = schema;
    if (field.required) required.push(field.identifier);
  }
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length ? { required } : {}),
  };
}

function nameOf(ctx: MockContext, objectId: number): string {
  const object = ctx.store.object(objectId);
  const version = object?.versions.find((v) => v.version === object.currentVersion);
  return version?.translations[object?.mainLanguage ?? '']?.name ?? Object.values(version?.translations ?? {})[0]?.name ?? '';
}

/** The form at a node: a readable, published object whose class collects information; undefined: 404. */
function formAt(ctx: MockContext, settings: MockFormsSettings, nodeId: number) {
  const node = ctx.store.node(nodeId);
  const object = node ? ctx.store.object(node.objectId) : undefined;
  if (!node || !object || object.currentVersion === 0 || !canRead(ctx, object, node)) return undefined;
  const info = classOf(ctx, object);
  if (!info) return undefined;
  const fields = formFields(settings, info.identifier, info);
  if (fields.length === 0) return undefined;
  const shown = fields.filter((f) => fieldShown(settings, info.identifier, f));
  const submittable = !fields.some((f) => f.required && !shown.includes(f));
  return { node, object, info, fields, shown, submittable };
}

/** A value of the contract (text, number, boolean, choice id) in the input format of the datatype's rule. */
function asText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'boolean') return value ? '1' : '0';
  if (typeof value === 'number' || typeof value === 'string') return String(value);
  return undefined;
}

/** The datatype's validation (its own message, never the value); undefined when valid. */
function validate(field: FormField, value: unknown): string | undefined {
  if (value !== undefined && value !== null && typeof value === 'object') return 'The value is not valid.';
  const text = asText(value);
  if (field.type === 'ezfloat') {
    const t = (text ?? '').trim();
    if (t === '') return field.required ? 'Input required.' : undefined;
    return /^-?\d+(\.\d+)?$/.test(t) ? undefined : 'The given input is not a floating point number.';
  }
  if (field.type === 'ezoption') {
    const t = (text ?? '').trim();
    if (t === '') return field.required ? 'Input required.' : undefined;
    return field.choices.some((c) => String(c.id) === t) ? undefined : 'The option does not exist.';
  }
  const info: ClassFieldInfo = {
    identifier: field.identifier,
    fieldName: field.identifier,
    name: field.name,
    description: '',
    datatype: field.type,
    graphqlType: null,
    mapped: true,
    required: field.required,
    translatable: false,
    searchable: false,
    options: [],
    informationCollector: true,
    constraints: { maxLength: null, minValue: null, maxValue: null, multiple: false, defaultValue: null },
  } as ClassFieldInfo;
  return validateCollectedValue(info, text)?.message;
}

/**
 * Answers a request of the set. `key` is the key or OAuth token the request was signed in with (undefined: anonymous).
 */
export function answerForms(
  ctx: MockContext,
  settings: MockFormsSettings,
  collections: MockCollectionOptions,
  request: { method: string; path: string; body: unknown },
  key: MockKey | undefined,
): FormsAnswer {
  const m = PATH.exec(request.path);
  if (!m) return problem(404, 'not_found', 'No such operation.');
  const nodeId = /^[1-9][0-9]{0,9}$/.test(m[1] ?? '') ? Number(m[1]) : NaN;
  if (!Number.isSafeInteger(nodeId)) return problem(400, 'bad_request', 'nodeId must be an integer of at least 1.');
  const submissions = m[2] !== undefined;
  const method = request.method.toUpperCase();
  if (!submissions && method !== 'GET') return problem(405, 'bad_request', 'Use GET.', {}, { Allow: 'GET' });
  if (submissions && method !== 'GET' && method !== 'POST') return problem(405, 'bad_request', 'Use GET or POST.', {}, { Allow: 'GET, POST' });

  const form = formAt(ctx, settings, nodeId);
  if (!form) return problem(404, 'not_found', `There is no form at node ${nodeId}.`);
  const { node, object, info } = form;
  const tags = [`c${object.id}`, `l${node.id}`];

  if (!submissions) {
    return ok(
      {
        nodeId: node.id,
        objectId: object.id,
        name: nameOf(ctx, object.id),
        classIdentifier: info.identifier,
        collectorType: settings.collectorTypes[info.identifier] ?? 'form',
        anonymous: anonymousAllowed(collections, info.identifier),
        handling: userDataOf(collections, info.identifier),
        apiSubmittable: form.submittable,
        fields: form.shown.map((f) => ({ ...f, choices: f.choices.map((c) => ({ ...c })) })),
        schema: submissionSchema(form.shown),
      },
      tags,
    );
  }

  if (method === 'GET') {
    if (ctx.user.anonymous || key?.public || !settings.readers.includes(ctx.user.id)) return problem(403, 'forbidden', 'Reading the submissions needs infocollector/read.');
    const all = collectionsOf(ctx.store).filter((c) => c.contentId === object.id).reverse();
    return ok({
      total: all.length,
      offset: 0,
      limit: 25,
      items: all.slice(0, 25).map((c) => ({
        id: c.id,
        created: c.created,
        modified: c.modified,
        creatorId: c.userId,
        values: Object.entries(c.values).map(([field, text]) => ({ field, name: form.fields.find((f) => f.identifier === field)?.name ?? field, type: form.fields.find((f) => f.identifier === field)?.type ?? '', text, int: 0, float: 0 })),
      })),
    });
  }

  // POST: a mutation needs the scope edit; a public read key never writes; an anonymous request without a key may
  if (key && (key.public || (key.key.startsWith('expk_') && !(key.scopes ?? []).includes('edit')))) {
    return problem(403, 'forbidden', 'The API key needs the scope edit for this operation.');
  }
  if (!form.submittable) {
    return problem(409, 'not_api_submittable', 'A required field of this form is hidden from the API (graphql.ini HiddenFieldList[]): submit it on the site.');
  }
  const body = request.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return problem(400, 'bad_request', 'The body is not a JSON object.');
  const extraKeys = Object.keys(body).filter((k) => k !== 'values');
  const raw = (body as Record<string, unknown>)['values'];
  if (extraKeys.length > 0 || typeof raw !== 'object' || raw === null || Array.isArray(raw)) return problem(400, 'bad_request', 'The body takes exactly {"values": {...}}.');
  const values = raw as Record<string, unknown>;
  if (ctx.user.anonymous && !anonymousAllowed(collections, info.identifier)) {
    return problem(401, 'unauthorized', 'Anonymous users cannot submit this form: log in');
  }
  // only the fields the definition offers (as the kernel's forms.submit does): a collector graphql.ini hides (a recipient
  // address) is refused like a field the form does not have, before anything is stored or mailed; the answer names
  // the fields, never a value
  // mock.forms.refuseNext: fields the site stopped offering since the app read the definition (one submission)
  const refused = settings.refuseNext.splice(0);
  const unknown = Object.keys(values).filter((k) => !form.shown.some((f) => f.identifier === k) || refused.includes(k));
  if (unknown.length > 0) {
    return problem(422, 'unknown_field', 'The submission has fields this form does not offer.', {
      errors: unknown.map((field) => ({ field, message: 'This form does not offer this field.' })),
    });
  }
  const handling = userDataOf(collections, info.identifier);
  const errors: { field: string; message: string }[] = [];
  for (const field of form.fields) {
    if (!field.supported) continue;
    const message = validate(field, values[field.identifier]);
    if (message !== undefined) errors.push({ field: field.identifier, message });
  }
  if (errors.length > 0) return problem(422, 'invalid', 'The form has errors.', { errors });
  const stored: Record<string, string> = {};
  for (const field of form.fields) {
    if (field.supported) stored[field.identifier] = asText(values[field.identifier]) ?? '';
  }
  const collection = storeSubmission(ctx, object.id, info.identifier, stored, handling);
  if (!collection) return problem(409, 'already_submitted', 'You have submitted this form already.');
  const type = settings.collectorTypes[info.identifier] ?? 'form';
  return ok({ collectionId: collection.id, handling, mailSent: settings.sendEmail.includes(type) });
}
