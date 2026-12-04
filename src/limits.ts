/**
 * The limits the kernel checks before a query runs: the depth of the query, its complexity (every field counts 1, a
 * list field its limit or first times the fields below it), and whether it reads the schema (introspection).
 */

import {
  Kind,
  getNamedType,
  isInterfaceType,
  isObjectType,
  type FieldNode,
  type FragmentDefinitionNode,
  type GraphQLCompositeType,
  type GraphQLNamedType,
  type GraphQLSchema,
  type OperationDefinitionNode,
  type SelectionSetNode,
} from 'graphql';

interface Walk {
  schema: GraphQLSchema;
  fragments: Map<string, FragmentDefinitionNode>;
  variables: Record<string, unknown>;
  defaultListLimit: number;
  maxListLimit: number;
}

function fieldsOf(type: GraphQLNamedType | undefined): Record<string, { args: readonly { name: string; type: unknown }[]; type: unknown }> | undefined {
  return isObjectType(type) || isInterfaceType(type) ? type.getFields() : undefined;
}

function argument(walk: Walk, node: FieldNode, name: string): unknown {
  const arg = node.arguments?.find((a) => a.name.value === name);
  if (!arg) return undefined;
  if (arg.value.kind === Kind.VARIABLE) return walk.variables[arg.value.name.value];
  return arg.value.kind === Kind.INT ? Number(arg.value.value) : undefined;
}

/** How deep a query goes: the root fields are level 0, and only fields with a selection count. */
export function queryDepth(walk: Walk, set: SelectionSetNode, level: number, seen: Set<string> = new Set()): number {
  let deepest = level;
  for (const selection of set.selections) {
    if (selection.kind === Kind.FIELD) {
      if (selection.selectionSet) deepest = Math.max(deepest, queryDepth(walk, selection.selectionSet, level + 1, seen));
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      deepest = Math.max(deepest, queryDepth(walk, selection.selectionSet, level, seen));
    } else {
      const fragment = walk.fragments.get(selection.name.value);
      if (fragment && !seen.has(fragment.name.value)) {
        deepest = Math.max(deepest, queryDepth(walk, fragment.selectionSet, level, new Set([...seen, fragment.name.value])));
      }
    }
  }
  return deepest;
}

/** The complexity of a selection on a type, as the kernel counts it. */
export function queryComplexity(walk: Walk, set: SelectionSetNode, type: GraphQLNamedType | undefined, seen: Set<string> = new Set()): number {
  let total = 0;
  for (const selection of set.selections) {
    if (selection.kind === Kind.FIELD) {
      if (selection.name.value.startsWith('__')) {
        total += 1;
        continue;
      }
      const def = fieldsOf(type)?.[selection.name.value];
      const inner = def ? getNamedType(def.type as Parameters<typeof getNamedType>[0]) : undefined;
      const below = selection.selectionSet ? queryComplexity(walk, selection.selectionSet, inner, seen) : 0;
      const isList = def?.args.some((a) => a.name === 'limit' || a.name === 'first') ?? false;
      if (isList) {
        const asked = argument(walk, selection, 'first') ?? argument(walk, selection, 'limit');
        const count = typeof asked === 'number' ? Math.min(Math.max(asked, 0), walk.maxListLimit) : walk.defaultListLimit;
        total += 1 + count * below;
      } else {
        total += 1 + below;
      }
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      const on = selection.typeCondition ? walk.schema.getType(selection.typeCondition.name.value) : type;
      total += queryComplexity(walk, selection.selectionSet, on ?? type, seen);
    } else {
      const fragment = walk.fragments.get(selection.name.value);
      if (fragment && !seen.has(fragment.name.value)) {
        const on = walk.schema.getType(fragment.typeCondition.name.value);
        total += queryComplexity(walk, fragment.selectionSet, on ?? type, new Set([...seen, fragment.name.value]));
      }
    }
  }
  return total;
}

/** The first field of a query that reads the schema (__schema, __type), or undefined. */
export function introspectionField(walk: Walk, set: SelectionSetNode, seen: Set<string> = new Set()): FieldNode | undefined {
  for (const selection of set.selections) {
    if (selection.kind === Kind.FIELD) {
      if (selection.name.value === '__schema' || selection.name.value === '__type') return selection;
      if (selection.selectionSet) {
        const found = introspectionField(walk, selection.selectionSet, seen);
        if (found) return found;
      }
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      const found = introspectionField(walk, selection.selectionSet, seen);
      if (found) return found;
    } else {
      const fragment = walk.fragments.get(selection.name.value);
      if (fragment && !seen.has(fragment.name.value)) {
        const found = introspectionField(walk, fragment.selectionSet, new Set([...seen, fragment.name.value]));
        if (found) return found;
      }
    }
  }
  return undefined;
}

export function makeWalk(schema: GraphQLSchema, fragments: FragmentDefinitionNode[], variables: Record<string, unknown>, defaultListLimit: number, maxListLimit: number): Walk {
  return { schema, fragments: new Map(fragments.map((f) => [f.name.value, f])), variables, defaultListLimit, maxListLimit };
}

/** The root type of an operation. */
export function rootType(schema: GraphQLSchema, operation: OperationDefinitionNode): GraphQLCompositeType | undefined {
  const type = operation.operation === 'query' ? schema.getQueryType() : operation.operation === 'mutation' ? schema.getMutationType() : schema.getSubscriptionType();
  return type ?? undefined;
}

