/**
 * The layouts of the page builder (explayouts) as the kernel's schema extension answers them: the root query
 * layout(id | identifier | urlAlias), the field layout of Location, the zones (a linked zone shows the blocks of the
 * zone at the end of its link chain), the blocks with their parameters, collections and children.
 */

import { badInput, contentAt, type MockContext } from './context.js';
import type { MockLayout, MockLayoutBlock, MockLayoutZone } from './types.js';

type Args = Record<string, unknown>;

function layoutsOf(ctx: MockContext): MockLayout[] {
  return ctx.store.data.layouts ?? [];
}

/** The layout the rules give a page: an exact rule before a subtree rule, the longest alias first. */
export function layoutForPath(ctx: MockContext, urlAlias: string): MockLayout | undefined {
  const path = urlAlias.replace(/^\/+|\/+$/g, '').toLowerCase();
  let best: { score: number; layoutId: number } | undefined;
  for (const rule of ctx.store.data.layoutRules ?? []) {
    const target = rule.urlAlias.replace(/^\/+|\/+$/g, '').toLowerCase();
    const exact = target === path;
    const below = rule.subtree === true && (target === '' || path === target || path.startsWith(`${target}/`));
    if (!exact && !below) continue;
    const score = (exact ? 1_000_000 : 0) + target.length;
    if (!best || score > best.score) best = { score, layoutId: rule.layoutId };
  }
  return best ? layoutsOf(ctx).find((l) => l.id === best.layoutId) : undefined;
}

/** A zone is linked with both halves: a layout id above 0 and a zone identifier that is not empty (isLinked()). */
function isLinked(zone: MockLayoutZone): boolean {
  return (zone.linkedLayoutId ?? 0) > 0 && (zone.linkedZone ?? '') !== '';
}

/**
 * The zone whose blocks a zone shows, as expLayoutsZone::resolveLinkedSource() finds it: the links are followed
 * through a chain with a seen-list; a cycle or a target that does not exist stops at the last zone reached. The
 * target layout need not be marked shared.
 */
export function sourceZone(ctx: MockContext, zone: MockLayoutZone): MockLayoutZone {
  let source = zone;
  const seen = new Set<string>();
  while (isLinked(source)) {
    const key = `${source.linkedLayoutId}:${source.linkedZone}`;
    if (seen.has(key)) break;
    seen.add(key);
    const from = source;
    const target = layoutsOf(ctx)
      .find((l) => l.id === from.linkedLayoutId)
      ?.zones.find((z) => z.identifier === from.linkedZone);
    if (!target) break;
    source = target;
  }
  return source;
}

const emptyToNull = (value: string | undefined): string | null => (value === undefined || value === '' ? null : value);

/** The blocks of a level in their stored position (the order given for equal or missing positions). */
function ordered(blocks: MockLayoutBlock[]): { block: MockLayoutBlock; position: number }[] {
  return blocks
    .map((block, index) => ({ block, position: block.position ?? index, index }))
    .sort((a, b) => a.position - b.position || a.index - b.index);
}

function blockValue(ctx: MockContext, block: MockLayoutBlock, position: number): Record<string, unknown> {
  const parameters = block.parameters ?? {};
  return {
    id: block.id,
    definition: block.definition,
    viewType: emptyToNull(block.viewType ?? 'default'),
    itemViewType: emptyToNull(block.itemViewType),
    name: emptyToNull(block.name),
    position,
    placeholder: emptyToNull(block.placeholder),
    parameters: Object.entries(parameters).map(([name, value]) => ({ name, value })),
    parameter: (args: Args) => {
      const name = String(args['name'] ?? '');
      return Object.prototype.hasOwnProperty.call(parameters, name) ? parameters[name] : null;
    },
    collectionType: block.collection?.type ?? null,
    items: () => {
      if (block.collection?.type !== 'manual') return [];
      return (block.collection.nodeIds ?? []).map((id) => contentAt(ctx, ctx.store.node(id), undefined)).filter((c) => c !== null);
    },
    children: () => ordered(block.children ?? []).map((b) => blockValue(ctx, b.block, b.position)),
  };
}

function zoneValue(ctx: MockContext, zone: MockLayoutZone): Record<string, unknown> {
  return {
    identifier: zone.identifier,
    // each half as stored, like the kernel: 0 and '' are null
    linkedLayoutId: zone.linkedLayoutId ? zone.linkedLayoutId : null,
    linkedZone: zone.linkedZone ? zone.linkedZone : null,
    blocks: () => ordered(sourceZone(ctx, zone).blocks ?? []).map((b) => blockValue(ctx, b.block, b.position)),
  };
}

/** A layout as the schema answers it: null for none, and for a layout of the administration (group admin). */
export function layoutValue(ctx: MockContext, layout: MockLayout | undefined): Record<string, unknown> | null {
  if (!layout || layout.group === 'admin') return null;
  return {
    id: layout.id,
    identifier: layout.identifier,
    name: layout.name ?? '',
    type: layout.type ?? '',
    shared: layout.shared === true,
    modified: layout.modified ?? null,
    zones: () => layout.zones.map((zone) => zoneValue(ctx, zone)),
    zone: (args: Args) => {
      const zone = layout.zones.find((z) => z.identifier === args['identifier']);
      return zone ? zoneValue(ctx, zone) : null;
    },
  };
}

/**
 * The root query layout(id | identifier | urlAlias): exactly one argument, counting an explicit null as given, as
 * the kernel counts the arguments it receives.
 */
export function layoutQuery(ctx: MockContext, args: Args): Record<string, unknown> | null {
  const given = ['id', 'identifier', 'urlAlias'].filter((name) => name in args && args[name] !== undefined);
  if (given.length !== 1) throw badInput('layout needs exactly one of id, identifier and urlAlias.');
  const value = args[given[0] as string];
  if (value === null) return null;
  if (given[0] === 'id') return layoutValue(ctx, layoutsOf(ctx).find((l) => l.id === value));
  if (given[0] === 'identifier') return layoutValue(ctx, layoutsOf(ctx).find((l) => l.identifier === value));
  return layoutValue(ctx, layoutForPath(ctx, String(value)));
}
