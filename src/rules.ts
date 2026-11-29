/**
 * Semantic checks that the JSON schema can't express. swagger-parser performs
 * these for Swagger 2.0 only, so we run them for OpenAPI 3.x ourselves.
 */
import { isMap, isScalar, isSeq, type Document } from 'yaml';
import { rangeForPointer, type Problem } from './specLoader';

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace', 'query'];

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const escape = (s: string) => s.replace(/~/g, '~0').replace(/\//g, '~1');

export function semanticProblems(spec: Obj, doc: Document): Problem[] {
  const problems: Problem[] = [];
  const push = (message: string, pointer: string, childKey?: string, severity: Problem['severity'] = 'error') =>
    problems.push({ message, severity, range: rangeForPointer(doc, pointer, childKey), source: 'spec' });

  const resolve = (value: unknown): unknown => {
    for (let i = 0; i < 20 && isObj(value) && typeof value.$ref === 'string' && value.$ref.startsWith('#'); i++) {
      value = resolvePointer(spec, value.$ref);
    }
    return value;
  };

  // Duplicate operationIds + path parameter consistency.
  const operationIds = new Map<string, string>();
  const paths = isObj(spec.paths) ? spec.paths : {};
  for (const [route, rawItem] of Object.entries(paths)) {
    const item = resolve(rawItem);
    if (!isObj(item)) continue;
    const itemPointer = `/paths/${escape(route)}`;
    const templateParams = [...route.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
    const pathLevel = paramsOf(item.parameters, resolve);

    for (const method of METHODS) {
      const op = item[method];
      if (!isObj(op)) continue;
      const opPointer = `${itemPointer}/${method}`;

      if (typeof op.operationId === 'string') {
        const first = operationIds.get(op.operationId);
        if (first) {
          push(`Duplicate operationId "${op.operationId}" (also used by ${first}). operationIds must be unique.`, `${opPointer}/operationId`);
        } else {
          operationIds.set(op.operationId, `${method.toUpperCase()} ${route}`);
        }
      }

      const declared = new Map([...pathLevel, ...paramsOf(op.parameters, resolve)]);
      const declaredPath = [...declared.values()].filter((p) => p.in === 'path').map((p) => p.name);
      for (const name of templateParams) {
        if (!declaredPath.includes(name)) {
          push(`Path parameter "{${name}}" in ${route} is not defined for ${method.toUpperCase()} (add a parameter with in: path).`, opPointer);
        }
      }
      for (const p of declared.values()) {
        if (p.in === 'path' && !templateParams.includes(p.name)) {
          push(`Parameter "${p.name}" is declared with in: path but ${route} has no {${p.name}} segment.`, opPointer);
        }
        if (p.in === 'path' && p.required !== true) {
          push(`Path parameter "${p.name}" must have required: true.`, opPointer, undefined, 'warning');
        }
      }
    }
  }

  // Local $refs that point nowhere (checked on the root file, where we have exact positions).
  const visit = (node: unknown): void => {
    if (isMap(node)) {
      for (const pair of node.items) {
        if (isScalar(pair.key) && pair.key.value === '$ref' && isScalar(pair.value) && typeof pair.value.value === 'string') {
          const ref = pair.value.value;
          if (ref.startsWith('#') && resolvePointer(spec, ref) === undefined) {
            const r = pair.value.range;
            problems.push({ message: `Unresolved $ref: ${ref}`, severity: 'error', range: r ? [r[0], r[1]] : [0, 0], source: 'refs' });
          }
        } else {
          visit(pair.value);
        }
      }
    } else if (isSeq(node)) {
      node.items.forEach(visit);
    }
  };
  visit(doc.contents);

  return problems;
}

function paramsOf(list: unknown, resolve: (v: unknown) => unknown): Map<string, Obj & { name: string; in: string }> {
  const out = new Map<string, Obj & { name: string; in: string }>();
  if (!Array.isArray(list)) return out;
  for (const raw of list) {
    const p = resolve(raw);
    if (isObj(p) && typeof p.name === 'string' && typeof p.in === 'string') {
      out.set(`${p.in}:${p.name}`, p as Obj & { name: string; in: string });
    }
  }
  return out;
}

export function resolvePointer(root: unknown, ref: string): unknown {
  const pointer = decodeURIComponent(ref.replace(/^#/, ''));
  if (pointer === '' || pointer === '/') return root;
  let node: unknown = root;
  for (const raw of pointer.split('/').slice(1)) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(node)) node = node[Number(key)];
    else if (isObj(node)) node = Object.prototype.hasOwnProperty.call(node, key) ? node[key] : undefined;
    else return undefined;
  }
  return node;
}
