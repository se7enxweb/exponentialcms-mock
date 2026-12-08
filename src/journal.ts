/**
 * The event journal of the mock: every change a mutation makes (and every event you add) as the kernel writes it,
 * for subscriptions (/api/graphql/subscribe, resumed by Last-Event-ID) and for signed webhooks.
 */

import { hmacHex, randomHex } from './util.js';
import type { MockEvent } from './types.js';

/**
 * The kinds of the kernel; `clear` reaches only a webhook or a subscription that names it.
 *
 * @example
 * ```ts
 * import { KERNEL_KINDS } from '@exponentialcms/mock';
 *
 * const published = mock.events([...KERNEL_KINDS].filter((k) => k === 'publish'));
 * ```
 */
export const KERNEL_KINDS = ['publish', 'update', 'trash', 'delete', 'move', 'hide', 'reveal', 'mutation', 'clear'] as const;

/**
 * The kinds declared for one recipient (`'recipient' => true` in the kernel, Exponential 6.0.15 or later): only that
 * user hears such an event on /api/graphql/subscribe, never another user, an anonymous subscriber or a webhook. The
 * recipient is no field of the event.
 *
 * @example
 * ```ts
 * import { RECIPIENT_KINDS } from '@exponentialcms/mock';
 *
 * console.log(RECIPIENT_KINDS); // ['notification.created']
 * ```
 */
export const RECIPIENT_KINDS: readonly string[] = ['notification.created'];

/**
 * The fields of a notification.created event, as the set notifications declares them.
 *
 * @example
 * ```ts
 * import type { NotificationCreated } from '@exponentialcms/mock';
 *
 * const notification: NotificationCreated = { id: 7, type: 'sandbox.test', source: 'shop', reference: 'order/42' };
 * mock.notify(15, notification); // only user 15 hears it on /api/graphql/subscribe
 * ```
 */
export interface NotificationCreated {
  id: number;
  type: string;
  source: string;
  reference: string;
}

/**
 * An event to add to the journal (mock.emitEvent): its kind, and any field of MockEvent; the rest gets defaults.
 *
 * @example
 * ```ts
 * import type { EventInput } from '@exponentialcms/mock';
 *
 * const clear: EventInput = { event: 'clear', data: { scope: 'content' } };
 * mock.emitEvent(clear);
 * ```
 */
export type EventInput = Partial<Omit<MockEvent, 'seq'>> & { event: string };

export class Journal {
  private list: MockEvent[] = [];
  private seq = 0;
  private readonly listeners = new Set<(event: MockEvent) => void>();

  constructor(
    private readonly now: () => Date,
    private readonly max: number = 10_000,
  ) {}

  /** Appends an event; the missing fields are empty, as for an event of a package. */
  append(input: EventInput): MockEvent {
    if (RECIPIENT_KINDS.includes(input.event) && (input.recipients ?? []).length !== 1) {
      throw new Error(`An event of the kind ${input.event} is for exactly one recipient (recipients: [userId])`);
    }
    this.seq++;
    const time = this.now();
    const event: MockEvent = {
      id: input.id ?? `${time.getTime()}${String(this.seq % 1000).padStart(3, '0')}-${randomHex(4)}`,
      event: input.event,
      time: input.time ?? time.toISOString(),
      objectId: input.objectId ?? null,
      remoteId: input.remoteId ?? null,
      version: input.version ?? null,
      classIdentifier: input.classIdentifier ?? null,
      name: input.name ?? null,
      language: input.language ?? null,
      languages: input.languages ?? [],
      nodeIds: input.nodeIds ?? [],
      mainNodeId: input.mainNodeId ?? null,
      parentNodeIds: input.parentNodeIds ?? [],
      oldParentNodeId: input.oldParentNodeId ?? null,
      newParentNodeId: input.newParentNodeId ?? null,
      mutation: input.mutation ?? null,
      migration: input.migration ?? null,
      objectIds: input.objectIds ?? [],
      data: input.data ?? {},
      pathStrings: [...(input.pathStrings ?? [])],
      tags: [...(input.tags ?? [])],
      seq: this.seq,
      sectionId: input.sectionId ?? null,
      recipients: [...(input.recipients ?? [])],
    };
    this.list.push(event);
    // a ring buffer: the oldest events go first (a Last-Event-ID older than them replays what is left)
    if (this.list.length > this.max) this.list.splice(0, this.list.length - this.max);
    for (const listener of this.listeners) listener(event);
    return event;
  }

  events(): MockEvent[] {
    return [...this.list];
  }

  /** The events after a position (the SSE id `1.<seq>`). */
  after(seq: number): MockEvent[] {
    return this.list.filter((e) => e.seq > seq);
  }

  get position(): number {
    return this.seq;
  }

  listen(listener: (event: MockEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  clear(): void {
    this.list = [];
    // the position keeps counting, so an SSE id of before a reset never names an event of after it
  }
}

/** The SSE id of an event, and the position an id names. */
export function sseId(event: MockEvent): string {
  return `1.${event.seq}`;
}

export function seqOf(id: string | null): number | undefined {
  const match = /^\d+\.(\d+)$/.exec(id ?? '');
  return match ? Number(match[1]) : undefined;
}

/**
 * Handles a webhook request in a test: a route of your app (Web Request in, Response out).
 *
 * @example
 * ```ts
 * import type { WebhookHandler } from '@exponentialcms/mock';
 *
 * const route: WebhookHandler = async (request) => new Response(request.headers.get('X-Exponential-Webhook') ? 'ok' : 'no', { status: 200 });
 * await mock.webhooks.deliver(route, { secret: 'test-secret' });
 * ```
 */
export type WebhookHandler = (request: Request) => Response | Promise<Response> | unknown;

/**
 * How mock.webhooks.deliver signs and sends: the end point's secret, which events, the end point's name, the attempt,
 * a fetch, and a time or secret that make the request old or forged.
 *
 * @example
 * ```ts
 * import type { DeliverOptions } from '@exponentialcms/mock';
 *
 * const forged: DeliverOptions = { secret: 'test-secret', signWith: 'wrong-secret', kinds: ['publish'] };
 * const [delivery] = await mock.webhooks.deliver(handleWebhook, forged);
 * console.log(delivery?.status); // your route's 401
 * ```
 */
export interface DeliverOptions {
  /** The signing secret of the end point. */
  secret: string;
  /** The events to send (default: those of the journal not yet sent to this target). */
  events?: MockEvent[];
  /** Only these kinds (default: every kind of the kernel but clear, as an end point with an empty Events[]). */
  kinds?: string[];
  /** The name of the end point (X-Exponential-Webhook, default mock). */
  webhook?: string;
  /** The attempt number (default 1). */
  attempt?: number;
  /** The fetch for a URL target (default globalThis.fetch). */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  /** The signing time, epoch seconds (default now): an old one tests the receiver's replay window. */
  timestamp?: number;
  /** Sign with another secret than the end point's: a forged request, for the receiver's 401. */
  signWith?: string;
}

/**
 * One webhook request the mock sent, with the target's answer: the event, the delivery id, the status and body, and
 * the request as sent.
 *
 * @example
 * ```ts
 * import type { WebhookDelivery } from '@exponentialcms/mock';
 *
 * const deliveries: WebhookDelivery[] = await mock.webhooks.deliver(handleWebhook, { secret: 'test-secret' });
 * console.log(deliveries.every((d) => d.ok));
 * ```
 */
export interface WebhookDelivery {
  eventId: string;
  event: string;
  deliveryId: string;
  status: number;
  ok: boolean;
  /** The body the target answered (text), when it answered with a Response. */
  body: string | undefined;
  /** The request as it was sent (headers and the raw body). */
  request: { url: string; headers: Record<string, string>; body: string };
}

/** A package's kind (layout.publish): dotted lowercase names, as expGraphQLEvents::isPackageKind. */
function isPackageKind(kind: string): boolean {
  return kind.length <= 64 && /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/.test(kind);
}

/** The kinds that change content, so every search answer (tag dq) may have changed: the kernel's CONTENT_KINDS. */
const CONTENT_KINDS: readonly string[] = ['publish', 'update', 'trash', 'delete', 'move', 'hide', 'reveal', 'mutation'];

/**
 * The purge tags of an event, as the kernel computes them (expGraphQLEvents::purgeTags): `c<object>`, `l<node>` of
 * its locations, `pl<parent>`, `l<parent>` and `p<parent>` of their parents and of both parents of a move, `p<node>` of
 * every node of its paths, and `dq` for the kinds that change content; `ez-all` for a cache clear; for an event of a
 * package the tags its package named; nothing for any other kind. Webhooks and subscriptions carry them as purgeTags.
 *
 * @param event - An event of the journal.
 * @returns The tags, in the kernel's order.
 *
 * @example
 * ```ts
 * import { createMockServer, purgeTags } from '@exponentialcms/mock';
 *
 * const mock = createMockServer();
 * const event = mock.emitEvent({ event: 'clear', data: { scope: 'content' } });
 * purgeTags(event); // ['ez-all']
 * ```
 */
export function purgeTags(event: MockEvent): string[] {
  if (event.event === 'clear') return ['ez-all'];
  if (isPackageKind(event.event)) return [...event.tags];
  if (!CONTENT_KINDS.includes(event.event)) return [];
  const tags = new Set<string>();
  for (const id of [...(event.objectId !== null ? [event.objectId] : []), ...event.objectIds]) if (id > 0) tags.add(`c${id}`);
  for (const id of [...event.nodeIds, ...(event.mainNodeId !== null ? [event.mainNodeId] : [])]) if (id > 0) tags.add(`l${id}`);
  const parents = [...event.parentNodeIds, ...(event.oldParentNodeId !== null ? [event.oldParentNodeId] : []), ...(event.newParentNodeId !== null ? [event.newParentNodeId] : [])];
  for (const id of parents) {
    if (id > 0) {
      tags.add(`pl${id}`);
      tags.add(`l${id}`);
      tags.add(`p${id}`);
    }
  }
  for (const path of event.pathStrings) {
    for (const part of path.split('/')) if (/^\d+$/.test(part) && Number(part) > 1) tags.add(`p${Number(part)}`);
  }
  tags.add('dq');
  return [...tags];
}

/**
 * The body of a webhook request (Payload=event), byte for byte as the kernel writes it:
 *
 *   const body = webhookBody(mock.events(['publish'])[0], 'front', 'delivery-1', 1);
 *
 * @example
 * ```ts
 * import { webhookBody } from '@exponentialcms/mock';
 *
 * const [event] = mock.events(['publish']);
 * if (event) console.log(webhookBody(event, 'front', 'delivery-1', 1));
 * ```
 */
export function webhookBody(event: MockEvent, webhook: string, delivery: string, attempt: number): string {
  const contentEvent: Record<string, unknown> = {
    id: event.id,
    event: event.event,
    time: event.time,
    objectId: event.objectId,
    remoteId: event.remoteId,
    version: event.version,
    classIdentifier: event.classIdentifier,
    name: event.name,
    language: event.language,
    languages: event.languages,
    nodeIds: event.nodeIds,
    mainNodeId: event.mainNodeId,
    parentNodeIds: event.parentNodeIds,
    oldParentNodeId: event.oldParentNodeId,
    newParentNodeId: event.newParentNodeId,
    mutation: event.mutation,
    migration: event.migration,
    objectIds: event.objectIds,
    // what a receiver purges, from the record (which also knows the paths the public fields leave out)
    purgeTags: purgeTags(event),
  };
  // the fields of a package event or a cache clear; a core event's payload has none (as expGraphQLEvents::publicFields)
  if (isPackageKind(event.event) || event.event === 'clear') contentEvent['data'] = event.data;
  return JSON.stringify({ data: { contentEvent }, extensions: { schema: 'exp-graphql-webhook/1', webhook, delivery, attempt } });
}

/** A signed webhook request for an event, as the kernel's cronjob sends it. */
export async function webhookRequest(event: MockEvent, url: string, options: DeliverOptions, now: Date): Promise<{ request: Request; delivery: string; headers: Record<string, string>; body: string }> {
  const webhook = options.webhook ?? 'mock';
  const delivery = `${now.getTime()}${randomHex(2)}-${randomHex(4)}`;
  const body = webhookBody(event, webhook, delivery, options.attempt ?? 1);
  const timestamp = String(options.timestamp ?? Math.floor(now.getTime() / 1000));
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': 'Exponential-Webhook/1',
    'X-Exponential-Webhook': webhook,
    'X-Exponential-Event': event.event,
    'X-Exponential-Event-Id': event.id,
    'X-Exponential-Delivery': delivery,
    'X-Exponential-Timestamp': timestamp,
    // HMAC-SHA-256 over `<timestamp>.<body>`, as the kernel signs (the client's verifyWebhook checks it)
    'X-Exponential-Signature': `sha256=${hmacHex(options.signWith ?? options.secret, `${timestamp}.${body}`)}`,
  };
  return { request: new Request(url, { method: 'POST', headers, body }), delivery, headers, body };
}
