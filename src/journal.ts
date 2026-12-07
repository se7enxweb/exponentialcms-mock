/**
 * The event journal of the mock: every change a mutation makes (and every event you add) as the kernel writes it,
 * for subscriptions (/api/graphql/subscribe, resumed by Last-Event-ID) and for signed webhooks.
 */

import { hmacHex, randomHex } from './util.js';
import type { MockEvent } from './types.js';

/** The kinds of the kernel; `clear` reaches only a webhook or a subscription that names it. */
export const KERNEL_KINDS = ['publish', 'update', 'trash', 'delete', 'move', 'hide', 'reveal', 'mutation', 'clear'] as const;

/**
 * The kinds declared for one recipient (`'recipient' => true` in the kernel, Exponential 6.0.15 or later): only that
 * user hears such an event on /api/graphql/subscribe, never another user, an anonymous subscriber or a webhook. The
 * recipient is no field of the event.
 */
export const RECIPIENT_KINDS: readonly string[] = ['notification.created'];

/** The fields of a notification.created event, as the set notifications declares them. */
export interface NotificationCreated {
  id: number;
  type: string;
  source: string;
  reference: string;
}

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

/** Handles a webhook request in a test: a route of your app (Web Request in, Response out). */
export type WebhookHandler = (request: Request) => Response | Promise<Response> | unknown;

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

/**
 * The body of a webhook request (Payload=event), byte for byte as the kernel writes it:
 *
 *   const body = webhookBody(mock.events(['publish'])[0], 'front', 'delivery-1', 1);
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
  };
  if (event.migration !== null) contentEvent['migration'] = event.migration;
  if (Object.keys(event.data).length > 0) contentEvent['data'] = event.data;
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
