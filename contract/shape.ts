/** The shape of an answer: its keys and the types of its values, so a real site and the mock can be compared. */

export type Shape = string | Shape[] | { [key: string]: Shape };

/** The shape of a value: objects by key, a list by the shape of its first item, scalars by their type. */
export function shapeOf(value: unknown): Shape {
  if (value === null) return 'null';
  if (Array.isArray(value)) return value.length === 0 ? [] : [shapeOf(value[0])];
  if (typeof value === 'object') {
    const out: Record<string, Shape> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) out[key] = shapeOf((value as Record<string, unknown>)[key]);
    return out;
  }
  return typeof value;
}

/**
 * The differences between two shapes, as paths. An empty list matches any list (one site has no items where the
 * other has some), and the values of `requestId`-like fields are not compared.
 */
export function shapeDiff(a: Shape, b: Shape, path = '$'): string[] {
  // a nullable field may be empty on one site and filled on the other; data that is null in one answer only is
  // compared by the error codes, not here
  if ((a === 'null' || b === 'null') && path !== '$.data') return [];
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length === 0 || b.length === 0) return [];
    return shapeDiff(a[0] as Shape, b[0] as Shape, `${path}[0]`);
  }
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const out: string[] = [];
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!(key in a)) out.push(`${path}.${key}: only in the second`);
      else if (!(key in b)) out.push(`${path}.${key}: only in the first`);
      else out.push(...shapeDiff(a[key] as Shape, b[key] as Shape, `${path}.${key}`));
    }
    return out;
  }
  return JSON.stringify(a) === JSON.stringify(b) ? [] : [`${path}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`];
}

/** The parts of an answer that are compared: data's shape, the error codes, paths and the extension keys. */
export function comparable(status: number, body: unknown): Record<string, unknown> {
  const answer = (body ?? {}) as { data?: unknown; errors?: { path?: unknown; locations?: unknown; extensions?: Record<string, unknown> }[]; extensions?: Record<string, unknown> };
  return {
    status: String(status),
    keys: Object.keys(answer).sort().join(' '),
    data: shapeOf(answer.data),
    errors: JSON.stringify((answer.errors ?? []).map((e) => ({ code: e.extensions?.['code'], path: e.path ?? null, hasLocations: Array.isArray(e.locations), extensionKeys: Object.keys(e.extensions ?? {}).sort() }))),
    extensions: Object.keys(answer.extensions ?? {}).sort().join(' '),
  };
}
