/**
 * Source navigation for OpenAPI documents: `$ref` lookup, JSON pointer -> source
 * range, the outline tree, and mapping preview anchors (what the user clicked in a
 * renderer) back to a JSON pointer.
 *
 * Like specLoader, this has no `vscode` dependency so it can be unit-tested.
 */
import { isMap, isScalar, isSeq, parseDocument, type Document, type Node as YamlNode, type Pair } from 'yaml';

export type Range = [number, number];

export const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace', 'query'] as const;

export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Follows a JSON pointer (`/a/b`, `~`-escaped, not URI-encoded) through plain JS data. */
export function resolvePointer(root: unknown, pointer: string): unknown {
  if (pointer === '' || pointer === '/') return root;
  let node = root;
  for (const raw of pointer.split('/').slice(1)) {
    const key = unescapePointer(raw);
    if (Array.isArray(node)) node = node[Number(key)];
    else if (isObj(node) && Object.prototype.hasOwnProperty.call(node, key)) node = node[key];
    else return undefined;
  }
  return node;
}

export function parseSource(text: string): Document {
  return parseDocument(text, { uniqueKeys: false, prettyErrors: false });
}

export function escapePointer(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

export function unescapePointer(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

const keyOf = (pair: Pair): string | undefined => (isScalar(pair.key) ? String(pair.key.value) : undefined);
const rangeOf = (node: unknown): Range | undefined => {
  const r = (node as YamlNode | null | undefined)?.range;
  return r ? [r[0], r[1]] : undefined;
};

// ---------------------------------------------------------------------------
// $ref under the cursor
// ---------------------------------------------------------------------------

export interface RefAt {
  ref: string;
  /** Range of the `$ref` value (including quotes in JSON). */
  range: Range;
}

/** Finds the `$ref` whose key or value contains `offset`. Only descends into nodes containing it. */
export function refAt(doc: Document, offset: number): RefAt | undefined {
  let node: unknown = doc.contents;
  while (node) {
    if (isMap(node)) {
      const pair = node.items.find((p) => {
        const start = rangeOf(p.key)?.[0];
        const end = rangeOf(p.value)?.[1] ?? rangeOf(p.key)?.[1];
        return start !== undefined && end !== undefined && offset >= start && offset <= end;
      });
      if (!pair) return undefined;
      if (keyOf(pair) === '$ref' && isScalar(pair.value) && typeof pair.value.value === 'string') {
        const range = rangeOf(pair.value);
        return range ? { ref: pair.value.value, range } : undefined;
      }
      node = pair.value;
    } else if (isSeq(node)) {
      node = node.items.find((item) => {
        const r = rangeOf(item);
        return r && offset >= r[0] && offset <= r[1];
      });
    } else {
      return undefined;
    }
  }
  return undefined;
}

export interface ParsedRef {
  /** Relative or absolute file part; undefined for a same-document ref (`#/...`). */
  file?: string;
  /** JSON pointer ('' for the whole document). */
  pointer: string;
  remote: boolean;
}

export function splitRef(ref: string): ParsedRef {
  const hash = ref.indexOf('#');
  const file = hash === -1 ? ref : ref.slice(0, hash);
  let pointer = hash === -1 ? '' : ref.slice(hash + 1);
  try {
    pointer = decodeURIComponent(pointer);
  } catch {
    /* keep as-is */
  }
  return { file: file || undefined, pointer, remote: /^[a-z][a-z0-9+.-]*:\/\//i.test(file) && !/^file:/i.test(file) };
}

// ---------------------------------------------------------------------------
// JSON pointer -> source location
// ---------------------------------------------------------------------------

export interface Located {
  /** The key of the pointed-to member (absent for the document root and array items). */
  keyRange?: Range;
  /** The value node. */
  valueRange: Range;
  /** From the key (or value) start to the value end. */
  fullRange: Range;
  node: unknown;
}

/** Exact lookup: undefined if any segment of the pointer is missing. */
export function locatePointer(doc: Document, pointer: string): Located | undefined {
  const segments = pointer === '' || pointer === '/' ? [] : pointer.replace(/^\//, '').split('/').map(unescapePointer);
  let node: unknown = doc.contents;
  let keyRange: Range | undefined;
  for (const segment of segments) {
    if (isMap(node)) {
      const pair = node.items.find((p) => keyOf(p) === segment);
      if (!pair) return undefined;
      keyRange = rangeOf(pair.key);
      node = pair.value;
      if (!node) {
        // `key:` with an empty value.
        return keyRange && { keyRange, valueRange: keyRange, fullRange: keyRange, node: null };
      }
    } else if (isSeq(node)) {
      const item = node.items[Number(segment)];
      if (item === undefined || !/^\d+$/.test(segment)) return undefined;
      keyRange = undefined;
      node = item;
    } else {
      return undefined;
    }
  }
  const valueRange = rangeOf(node);
  if (!valueRange) return undefined;
  return { keyRange, valueRange, fullRange: [keyRange?.[0] ?? valueRange[0], valueRange[1]], node };
}

/** If `node` is `{ $ref: "..." }`, returns the ref string. */
export function refOfNode(node: unknown): string | undefined {
  if (!isMap(node)) return undefined;
  const pair = node.items.find((p) => keyOf(p) === '$ref');
  return pair && isScalar(pair.value) && typeof pair.value.value === 'string' ? pair.value.value : undefined;
}

// ---------------------------------------------------------------------------
// Outline
// ---------------------------------------------------------------------------

export type OutlineKind = 'group' | 'info' | 'server' | 'tag' | 'path' | 'operation' | 'webhook' | 'component' | 'security';

export interface OutlineNode {
  label: string;
  description?: string;
  tooltip?: string;
  kind: OutlineKind;
  /** HTTP method for operations. */
  method?: string;
  /** Component type for components, e.g. "schemas". */
  componentType?: string;
  pointer: string;
  /** What to select when navigating (usually the key). */
  selection: Range;
  /** The whole entry, used to follow the cursor. */
  range: Range;
  children?: OutlineNode[];
}

const COMPONENT_GROUPS: Array<[string, string]> = [
  ['schemas', 'Schemas'],
  ['responses', 'Responses'],
  ['parameters', 'Parameters'],
  ['examples', 'Examples'],
  ['requestBodies', 'Request Bodies'],
  ['headers', 'Headers'],
  ['securitySchemes', 'Security Schemes'],
  ['links', 'Links'],
  ['callbacks', 'Callbacks'],
  ['pathItems', 'Path Items'],
  ['mediaTypes', 'Media Types'],
];

const SWAGGER2_GROUPS: Array<[string, string]> = [
  ['definitions', 'Definitions'],
  ['parameters', 'Parameters'],
  ['responses', 'Responses'],
  ['securityDefinitions', 'Security Definitions'],
];

export function buildOutline(doc: Document): OutlineNode[] {
  const root = doc.contents;
  if (!isMap(root)) return [];
  const nodes: OutlineNode[] = [];
  const top = (key: string) => root.items.find((p) => keyOf(p) === key);
  const isSwagger2 = top('swagger') !== undefined;

  const entry = (pair: Pair, pointer: string, kind: OutlineKind, label: string, extra: Partial<OutlineNode> = {}): OutlineNode | undefined => {
    const key = rangeOf(pair.key);
    if (!key) return undefined;
    const end = rangeOf(pair.value)?.[1] ?? key[1];
    return { label, kind, pointer, selection: key, range: [key[0], end], ...extra };
  };
  const scalarText = (map: unknown, key: string): string | undefined => {
    if (!isMap(map)) return undefined;
    const pair = map.items.find((p) => keyOf(p) === key);
    return pair && isScalar(pair.value) && pair.value.value != null ? String(pair.value.value) : undefined;
  };
  const refDescription = (value: unknown): string | undefined => {
    const ref = refOfNode(value);
    return ref ? `→ ${ref}` : undefined;
  };

  // Info
  const info = top('info');
  if (info) {
    const title = scalarText(info.value, 'title');
    const version = scalarText(info.value, 'version');
    const node = entry(info, '/info', 'info', title ?? 'Info', { description: version ? `v${version}` : undefined });
    if (node) nodes.push(node);
  }

  // Servers
  const servers = top('servers');
  if (servers && isSeq(servers.value)) {
    const group = entry(servers, '/servers', 'group', 'Servers', { children: [] });
    servers.value.items.forEach((item, i) => {
      const r = rangeOf(item);
      const url = scalarText(item, 'url');
      if (r && group) group.children!.push({ label: url ?? `Server ${i + 1}`, description: scalarText(item, 'description'), kind: 'server', pointer: `/servers/${i}`, selection: r, range: r });
    });
    if (group?.children!.length) nodes.push(group);
  }

  // Tags
  const tags = top('tags');
  if (tags && isSeq(tags.value)) {
    const group = entry(tags, '/tags', 'group', 'Tags', { children: [] });
    tags.value.items.forEach((item, i) => {
      const r = rangeOf(item);
      const name = scalarText(item, 'name');
      if (r && group && name) group.children!.push({ label: name, description: scalarText(item, 'description'), kind: 'tag', pointer: `/tags/${i}`, selection: r, range: r });
    });
    if (group?.children!.length) nodes.push(group);
  }

  // Paths and webhooks
  const pathGroup = (key: string, label: string, itemKind: OutlineKind): void => {
    const pair = top(key);
    if (!pair || !isMap(pair.value)) return;
    const group = entry(pair, `/${key}`, 'group', label, { description: undefined, children: [] });
    if (!group) return;
    let operations = 0;
    for (const itemPair of pair.value.items) {
      const route = keyOf(itemPair);
      if (route === undefined || route.startsWith('x-')) continue;
      const pointer = `/${key}/${escapePointer(route)}`;
      const node = entry(itemPair, pointer, itemKind, route, { description: refDescription(itemPair.value), children: [] });
      if (!node) continue;
      if (isMap(itemPair.value)) {
        for (const opPair of itemPair.value.items) {
          const method = keyOf(opPair);
          if (!method || !(HTTP_METHODS as readonly string[]).includes(method)) continue;
          const summary = scalarText(opPair.value, 'summary');
          const operationId = scalarText(opPair.value, 'operationId');
          const op = entry(opPair, `${pointer}/${method}`, 'operation', method.toUpperCase(), {
            method,
            description: summary ?? operationId,
            tooltip: [`${method.toUpperCase()} ${route}`, summary, operationId && `operationId: ${operationId}`].filter(Boolean).join('\n'),
          });
          if (op) node.children!.push(op);
        }
        // OpenAPI 3.2: additionalOperations for custom methods.
        const extra = itemPair.value.items.find((p) => keyOf(p) === 'additionalOperations');
        if (extra && isMap(extra.value)) {
          for (const opPair of extra.value.items) {
            const method = keyOf(opPair);
            if (!method) continue;
            const op = entry(opPair, `${pointer}/additionalOperations/${escapePointer(method)}`, 'operation', method.toUpperCase(), {
              method: method.toLowerCase(),
              description: scalarText(opPair.value, 'summary') ?? scalarText(opPair.value, 'operationId'),
            });
            if (op) node.children!.push(op);
          }
        }
      }
      operations += node.children!.length;
      group.children!.push(node);
    }
    group.description = `${group.children!.length} · ${operations} op${operations === 1 ? '' : 's'}`;
    if (group.children!.length) nodes.push(group);
  };
  pathGroup('paths', 'Paths', 'path');
  pathGroup('webhooks', 'Webhooks', 'webhook');

  // Components (OpenAPI 3) or definitions & co. (Swagger 2)
  const componentGroup = (pair: Pair | undefined, pointer: string, type: string, label: string): OutlineNode | undefined => {
    if (!pair || !isMap(pair.value)) return undefined;
    const group = entry(pair, pointer, 'group', label, { children: [] });
    if (!group) return undefined;
    for (const item of pair.value.items) {
      const name = keyOf(item);
      if (name === undefined) continue;
      const kind = type === 'securitySchemes' || type === 'securityDefinitions' ? 'security' : 'component';
      const node = entry(item, `${pointer}/${escapePointer(name)}`, kind, name, {
        componentType: type,
        description: refDescription(item.value) ?? scalarText(item.value, 'type'),
      });
      if (node) group.children!.push(node);
    }
    group.description = String(group.children!.length);
    return group.children!.length ? group : undefined;
  };
  if (isSwagger2) {
    for (const [type, label] of SWAGGER2_GROUPS) {
      const group = componentGroup(top(type), `/${type}`, type, label);
      if (group) nodes.push(group);
    }
  } else {
    const components = top('components');
    if (components && isMap(components.value)) {
      const group = entry(components, '/components', 'group', 'Components', { children: [] });
      for (const [type, label] of COMPONENT_GROUPS) {
        const typePair = components.value.items.find((p) => keyOf(p) === type);
        const child = componentGroup(typePair, `/components/${type}`, type, label);
        if (child && group) group.children!.push(child);
      }
      if (group?.children!.length) nodes.push(group);
    }
  }
  return nodes;
}

/** Deepest outline node whose range contains `offset`, with its ancestors (outermost first). */
export function outlinePathAt(nodes: OutlineNode[], offset: number): OutlineNode[] {
  const path: OutlineNode[] = [];
  let level: OutlineNode[] | undefined = nodes;
  while (level) {
    const hit: OutlineNode | undefined = level.find((n) => offset >= n.range[0] && offset <= n.range[1]);
    if (!hit) break;
    path.push(hit);
    level = hit.children;
  }
  return path;
}

// ---------------------------------------------------------------------------
// Preview anchors -> JSON pointer
// ---------------------------------------------------------------------------

/**
 * Anchors are produced by the webview from the clicked element and its ancestors:
 *   op:<method> <path or webhook name>   (Swagger UI)
 *   schema:<name> / tag:<name>           (Swagger UI)
 *   scalar:<section id without "api-N/"> (Scalar, e.g. "tag/pet/GET/pet/{petId}", "models/Pet")
 *   redoc:<section id or route>          (Redoc, e.g. "/pet/getpetbyid")
 * Returns the pointer of the first anchor that resolves in `spec`, nearest element first.
 */
export function pointerForAnchors(spec: unknown, anchors: string[]): string | undefined {
  if (!isObj(spec)) return undefined;
  for (const anchor of anchors) {
    const pointer = pointerForAnchor(spec, anchor);
    if (pointer !== undefined) return pointer;
  }
  return undefined;
}

/** Renderers slugify names differently; compare letters and digits only. */
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const METHOD_RE = new RegExp(`^(${HTTP_METHODS.join('|')})$`, 'i');

function pointerForAnchor(spec: Obj, anchor: string): string | undefined {
  const colon = anchor.indexOf(':');
  if (colon === -1) return undefined;
  const kind = anchor.slice(0, colon);
  const value = anchor.slice(colon + 1);
  switch (kind) {
    case 'op': {
      const space = value.indexOf(' ');
      return space === -1 ? undefined : findOperation(spec, value.slice(0, space), value.slice(space + 1));
    }
    case 'schema':
      return findSchema(spec, value);
    case 'tag':
      return findTag(spec, value);
    case 'scalar':
      return scalarAnchor(spec, value);
    case 'redoc':
      return redocAnchor(spec, value);
    default:
      return undefined;
  }
}

/** Matches a path (`/pet/{petId}`) or webhook name; webhook names are compared loosely. */
function findOperation(spec: Obj, method: string, route: string): string | undefined {
  const m = method.toLowerCase();
  for (const group of ['paths', 'webhooks']) {
    const items = spec[group];
    if (!isObj(items)) continue;
    const exact = Object.keys(items).find((k) => k === route);
    const key = exact ?? (route.startsWith('/') && group === 'paths' ? undefined : Object.keys(items).find((k) => norm(k) === norm(route)));
    if (key === undefined) continue;
    const item = items[key];
    const base = `/${group}/${escapePointer(key)}`;
    if (isObj(item) && isObj(item[m])) return `${base}/${m}`;
    if (isObj(item) && isObj(item.additionalOperations)) {
      const custom = Object.keys(item.additionalOperations).find((k) => k.toLowerCase() === m);
      if (custom) return `${base}/additionalOperations/${escapePointer(custom)}`;
    }
    return base;
  }
  return undefined;
}

function findOperationById(spec: Obj, slug: string): string | undefined {
  for (const group of ['paths', 'webhooks']) {
    const items = spec[group];
    if (!isObj(items)) continue;
    for (const [route, item] of Object.entries(items)) {
      if (!isObj(item)) continue;
      for (const method of HTTP_METHODS) {
        const op = item[method];
        if (isObj(op) && typeof op.operationId === 'string' && norm(op.operationId) === norm(slug)) {
          return `/${group}/${escapePointer(route)}/${method}`;
        }
      }
    }
  }
  return undefined;
}

function findSchema(spec: Obj, name: string): string | undefined {
  const containers: Array<[unknown, string]> = [
    [isObj(spec.components) ? spec.components.schemas : undefined, '/components/schemas'],
    [spec.definitions, '/definitions'],
  ];
  for (const [container, base] of containers) {
    if (!isObj(container)) continue;
    const key = name in container ? name : Object.keys(container).find((k) => norm(k) === norm(name));
    if (key !== undefined) return `${base}/${escapePointer(key)}`;
  }
  return undefined;
}

function findTag(spec: Obj, name: string): string | undefined {
  if (Array.isArray(spec.tags)) {
    const i = spec.tags.findIndex((t) => isObj(t) && typeof t.name === 'string' && (t.name === name || norm(t.name) === norm(name)));
    if (i !== -1) return `/tags/${i}`;
  }
  // Tag only used on operations: jump to the first operation carrying it.
  const paths = spec.paths;
  if (isObj(paths)) {
    for (const [route, item] of Object.entries(paths)) {
      if (!isObj(item)) continue;
      for (const method of HTTP_METHODS) {
        const op = item[method];
        if (isObj(op) && Array.isArray(op.tags) && op.tags.some((t) => typeof t === 'string' && norm(t) === norm(name))) {
          return `/paths/${escapePointer(route)}/${method}`;
        }
      }
    }
  }
  return undefined;
}

function scalarAnchor(spec: Obj, id: string): string | undefined {
  // Scalar suffixes ids of nested elements, e.g. "tag/pet/PUT/pet.body.name"; the section id
  // itself is also an ancestor, so unresolvable suffixed ids simply fall through.
  let m = /^(?:tag\/[^/]+\/)?([A-Za-z]+)\/(.*)$/.exec(id);
  if (m && METHOD_RE.test(m[1])) return findOperation(spec, m[1], `/${m[2]}`);
  m = /^webhook\/([A-Za-z]+)\/(.+)$/.exec(id);
  if (m) return findOperation(spec, m[1], m[2]);
  m = /^models\/(.+)$/.exec(id);
  if (m) return findSchema(spec, m[1]);
  m = /^tag\/([^/]+)$/.exec(id);
  if (m) return findTag(spec, m[1]);
  if (id === 'models') return isObj(spec.components) && isObj(spec.components.schemas) ? '/components/schemas' : isObj(spec.definitions) ? '/definitions' : undefined;
  if (id === 'webhooks') return isObj(spec.webhooks) ? '/webhooks' : undefined;
  if (id.startsWith('description/')) return isObj(spec.info) ? '/info' : undefined;
  return undefined;
}

function redocAnchor(spec: Obj, route: string): string | undefined {
  const segments = route.split('/').filter(Boolean);
  if (segments.length === 0) return isObj(spec.info) ? '/info' : undefined;
  // Operations without an operationId: ".../paths/<route slug>/<method>"
  const p = segments.lastIndexOf('paths');
  if (p !== -1 && segments.length === p + 3 && METHOD_RE.test(segments[p + 2])) {
    return findOperation(spec, segments[p + 2], segments[p + 1]) ?? findOperationBySlug(spec, segments[p + 1], segments[p + 2]);
  }
  if (segments.length >= 2) {
    const byId = findOperationById(spec, segments[segments.length - 1]);
    if (byId) return byId;
  }
  if (segments[0] === 'webhooks' && isObj(spec.webhooks)) return '/webhooks';
  return findTag(spec, segments[0]);
}

function findOperationBySlug(spec: Obj, routeSlug: string, method: string): string | undefined {
  const paths = spec.paths;
  if (!isObj(paths)) return undefined;
  const route = Object.keys(paths).find((k) => norm(k) === norm(routeSlug));
  return route === undefined ? undefined : findOperation(spec, method, route);
}
