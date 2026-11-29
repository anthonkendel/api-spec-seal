/**
 * Parses, bundles and validates an OpenAPI / Swagger document.
 *
 * This module deliberately has no dependency on the `vscode` API so it can be
 * unit-tested in plain Node. All file-system access goes through the injected
 * `readFile` / `isPathAllowed` callbacks, which is where the security policy
 * (workspace-only, no network) is enforced.
 */
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { $RefParser } from '@apidevtools/json-schema-ref-parser';
import SwaggerParser from '@apidevtools/swagger-parser';
import { Document, isMap, isScalar, isSeq, LineCounter, parseDocument, type Node as YamlNode } from 'yaml';
import { describeVersion, detectSpec, type DetectedSpec } from './detect';
import { semanticProblems } from './rules';

export type Severity = 'error' | 'warning' | 'info';

export interface Problem {
  message: string;
  severity: Severity;
  /** Character offsets [start, end] in the root document, when known. */
  range?: [number, number];
  /** File the problem originates from, when it is not the root document. */
  file?: string;
  source: 'parser' | 'refs' | 'schema' | 'spec';
}

export interface LoadOptions {
  /** Absolute file-system path of the document; undefined for untitled documents. */
  filePath?: string;
  resolveExternalRefs: boolean;
  validate: boolean;
  isPathAllowed(fsPath: string): boolean;
  readFile(fsPath: string): Promise<string>;
}

export interface LoadResult {
  /** The bundled spec (external refs inlined), ready for a renderer. Undefined on fatal errors. */
  spec?: Record<string, unknown>;
  detected?: DetectedSpec;
  title?: string;
  operationCount: number;
  problems: Problem[];
  /** Absolute paths of other local files this spec pulls in via $ref. */
  dependencies: string[];
}

/** Versions swagger-parser can validate. Anything else is rendered but not schema-validated. */
const VALIDATABLE = /^(2\.0|3\.0\.[0-4]|3\.1\.[0-2])$/;
const ALLOWED_REF_EXTENSIONS = new Set(['.yaml', '.yml', '.json']);
const MAX_REPORTED_SCHEMA_ERRORS = 25;
const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace', 'query'];

export async function loadSpec(text: string, options: LoadOptions): Promise<LoadResult> {
  const problems: Problem[] = [];
  const result: LoadResult = { operationCount: 0, problems, dependencies: [] };

  // 1. Parse YAML / JSON (JSON is valid YAML 1.2, so one parser gives us source ranges for both).
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter, uniqueKeys: true, prettyErrors: false });
  for (const err of doc.errors) {
    problems.push({ message: err.message.split('\n')[0], severity: 'error', range: [err.pos[0], err.pos[1]], source: 'parser' });
  }
  for (const warn of doc.warnings) {
    problems.push({ message: warn.message.split('\n')[0], severity: 'warning', range: [warn.pos[0], warn.pos[1]], source: 'parser' });
  }
  if (doc.errors.length > 0) {
    return result;
  }

  let root: unknown;
  try {
    // maxAliasCount guards against "billion laughs" style alias expansion.
    root = doc.toJS({ maxAliasCount: 100 });
  } catch (err) {
    problems.push({ message: errorMessage(err), severity: 'error', range: [0, 0], source: 'parser' });
    return result;
  }
  if (!isPlainObject(root)) {
    problems.push({ message: 'The document root must be an object.', severity: 'error', range: [0, 0], source: 'parser' });
    return result;
  }

  result.detected = detectFromObject(root) ?? detectSpec(text);
  if (!result.detected) {
    problems.push({ message: 'Not an OpenAPI or Swagger document: missing a top-level "openapi" or "swagger" field.', severity: 'error', range: [0, 0], source: 'spec' });
    return result;
  }
  const info = root.info;
  result.title = isPlainObject(info) && typeof info.title === 'string' ? info.title : undefined;

  // 2. Bundle: inline external file $refs using our own, locked-down resolver.
  const basePath = options.filePath ?? path.join(path.sep, 'untitled', 'openapi.yaml');
  const dependencies = new Set<string>();
  const refProblems: Problem[] = [];
  let bundled: Record<string, unknown> = root;
  try {
    const parser = new $RefParser();
    bundled = (await parser.bundle(basePath, structuredClone(root) as never, {
      resolve: {
        file: false,
        http: false,
        external: true,
        localFiles: {
          order: 1,
          canRead: true,
          read: async (file: { url: string }) => {
            const target = toFsPath(file.url);
            const denied = denyReason(target, options);
            if (denied) {
              refProblems.push({ message: denied, severity: 'warning', range: findRefRange(doc, file.url, basePath), source: 'refs' });
              throw new Error(denied);
            }
            dependencies.add(target);
            return options.readFile(target);
          },
        },
      },
      dereference: { circular: true },
    } as never)) as unknown as Record<string, unknown>;
  } catch (err) {
    // Keep rendering the unbundled document; renderers will show the unresolved refs.
    if (refProblems.length === 0) {
      problems.push({ message: `Could not resolve $refs: ${errorMessage(err)}`, severity: 'warning', range: [0, 0], source: 'refs' });
    }
  }
  problems.push(...dedupe(refProblems));
  result.dependencies = [...dependencies];
  result.spec = bundled;
  result.operationCount = countOperations(bundled);

  // 3. Validate against the official JSON schema + semantic spec rules.
  if (options.validate) {
    if (!VALIDATABLE.test(result.detected.version)) {
      problems.push({
        message: `${describeVersion(result.detected)} is rendered but not schema-validated (validator supports Swagger 2.0, OpenAPI 3.0.x and 3.1.x).`,
        severity: 'info',
        range: versionRange(doc),
        source: 'schema',
      });
    } else {
      problems.push(...(await validate(bundled, doc)));
    }
    const semantic = semanticProblems(bundled, doc);
    if (semantic.some((p) => p.message.startsWith('Unresolved $ref'))) {
      // Our located error replaces the parser's generic one.
      const generic = /missing \$ref pointer|could not resolve \$refs/i;
      for (let i = problems.length - 1; i >= 0; i--) if (generic.test(problems[i].message)) problems.splice(i, 1);
    }
    problems.push(...semantic);
  }

  return result;
}

async function validate(spec: Record<string, unknown>, doc: Document): Promise<Problem[]> {
  try {
    // External refs are already inlined, so the validator never needs to touch disk or network.
    await new SwaggerParser().validate(structuredClone(spec) as never, {
      resolve: { file: false, http: false, external: false },
      // Semantic rules are handled by ./rules for every version, with source locations.
      validate: { schema: true, spec: false },
    } as never);
    return [];
  } catch (err) {
    const details = (err as { details?: Array<{ instancePath?: string; message?: string; params?: Record<string, unknown> }> }).details;
    if (Array.isArray(details) && details.length > 0) {
      return pickMostSpecific(details)
        .slice(0, MAX_REPORTED_SCHEMA_ERRORS)
        .map((d) => {
          const pointer = d.instancePath ?? '';
          const where = pointer ? pointer.replace(/~1/g, '/').replace(/~0/g, '~') : '(root)';
          const extra = d.params && typeof d.params.additionalProperty === 'string' ? `: "${d.params.additionalProperty}"` : '';
          return {
            message: `${where} ${d.message ?? 'is invalid'}${extra}`,
            severity: 'error' as const,
            range: rangeForPointer(doc, pointer, d.params?.additionalProperty as string | undefined),
            source: 'schema' as const,
          };
        });
    }
    // Semantic (spec) validation errors and other failures: message only.
    const message = errorMessage(err);
    const pathMatch = /Validation failed\.\s*(\/[^\s]*)/.exec(message);
    return message
      .split('\n')
      .map((m) => m.trim())
      .filter(Boolean)
      .slice(0, MAX_REPORTED_SCHEMA_ERRORS)
      .map((m) => ({
        message: m,
        severity: 'error' as const,
        range: pathMatch ? rangeForPointer(doc, pathMatch[1]) : [0, 0],
        source: 'spec' as const,
      }));
  }
}

/** AJV reports every failed branch of oneOf/anyOf; keep only the deepest error per location prefix. */
function pickMostSpecific<T extends { instancePath?: string; message?: string }>(errors: T[]): T[] {
  const seen = new Set<string>();
  const sorted = [...errors].sort((a, b) => (b.instancePath?.length ?? 0) - (a.instancePath?.length ?? 0));
  const kept: T[] = [];
  for (const e of sorted) {
    const key = `${e.instancePath}|${e.message}`;
    if (seen.has(key)) continue;
    const p = e.instancePath ?? '';
    if (kept.some((k) => (k.instancePath ?? '').startsWith(p + '/') )) continue;
    seen.add(key);
    kept.push(e);
  }
  return kept.reverse();
}

function denyReason(target: string, options: LoadOptions): string | undefined {
  if (!options.resolveExternalRefs) {
    return `External $ref not resolved (disabled by settings or untrusted workspace): ${target}`;
  }
  if (!options.filePath) {
    return `External $refs are not resolved for unsaved documents: ${target}`;
  }
  if (!ALLOWED_REF_EXTENSIONS.has(path.extname(target).toLowerCase())) {
    return `External $ref blocked: only .yaml, .yml and .json files may be referenced (${target}).`;
  }
  if (!options.isPathAllowed(target)) {
    return `External $ref blocked: ${target} is outside the workspace (see "apiSpecSeal.refs.allowOutsideWorkspace").`;
  }
  return undefined;
}

function toFsPath(url: string): string {
  if (/^https?:\/\//i.test(url)) {
    // Never fetch over the network; surface a clear reason instead.
    throw new Error(`Remote $ref blocked (network access is disabled): ${url}`);
  }
  if (url.startsWith('file://')) {
    return fileURLToPath(url);
  }
  // json-schema-ref-parser hands us URL-encoded POSIX-style paths (also on Windows: "/C:/...").
  let decoded = decodeURIComponent(url.split('#')[0]);
  if (/^\/[a-zA-Z]:\//.test(decoded)) {
    decoded = decoded.slice(1);
  }
  return path.normalize(decoded);
}

function detectFromObject(root: Record<string, unknown>): DetectedSpec | undefined {
  if (typeof root.openapi === 'string') return { kind: 'openapi', version: root.openapi };
  if (typeof root.swagger === 'string') return { kind: 'swagger', version: root.swagger };
  return undefined;
}

export function countOperations(spec: Record<string, unknown>): number {
  let count = 0;
  const groups = [spec.paths, spec.webhooks];
  for (const group of groups) {
    if (!isPlainObject(group)) continue;
    for (const item of Object.values(group)) {
      if (!isPlainObject(item)) continue;
      for (const method of HTTP_METHODS) {
        if (isPlainObject(item[method])) count++;
      }
      if (isPlainObject(item.additionalOperations)) {
        count += Object.keys(item.additionalOperations).length;
      }
    }
  }
  return count;
}

// ---------------------------------------------------------------------------
// Source-location helpers: map JSON pointers back onto the YAML/JSON text.
// ---------------------------------------------------------------------------

export function rangeForPointer(doc: Document, pointer: string, childKey?: string): [number, number] {
  const segments = pointer
    .split('/')
    .slice(1)
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
  if (childKey) segments.push(childKey);

  let node: unknown = doc.contents;
  let best: [number, number] = versionRange(doc);
  for (const segment of segments) {
    if (isMap(node)) {
      const pair = node.items.find((p) => isScalar(p.key) && String(p.key.value) === segment);
      if (!pair) break;
      const keyRange = (pair.key as YamlNode).range;
      if (keyRange) best = [keyRange[0], keyRange[1]];
      node = pair.value;
    } else if (isSeq(node)) {
      const item = node.items[Number(segment)] as YamlNode | undefined;
      if (!item) break;
      if (item.range) best = [item.range[0], item.range[1]];
      node = item;
    } else {
      break;
    }
  }
  return best;
}

function versionRange(doc: Document): [number, number] {
  if (isMap(doc.contents)) {
    const pair = doc.contents.items.find((p) => isScalar(p.key) && (p.key.value === 'openapi' || p.key.value === 'swagger'));
    const r = (pair?.key as YamlNode | undefined)?.range;
    if (r) return [r[0], r[1]];
  }
  return [0, 0];
}

/** Best effort: find the `$ref` scalar in the root doc that points at the given file. */
function findRefRange(doc: Document, url: string, basePath: string): [number, number] {
  const wanted = path.basename(decodeURIComponent(url.split('#')[0]));
  let found: [number, number] | undefined;
  const visit = (node: unknown): void => {
    if (found) return;
    if (isMap(node)) {
      for (const pair of node.items) {
        if (isScalar(pair.key) && pair.key.value === '$ref' && isScalar(pair.value) && typeof pair.value.value === 'string') {
          const ref = pair.value.value.split('#')[0];
          if (ref && (path.basename(ref) === wanted || path.resolve(path.dirname(basePath), ref) === url)) {
            const r = pair.value.range;
            if (r) found = [r[0], r[1]];
            return;
          }
        }
        visit(pair.value);
      }
    } else if (isSeq(node)) {
      node.items.forEach(visit);
    }
  };
  visit(doc.contents);
  return found ?? [0, 0];
}

function dedupe(problems: Problem[]): Problem[] {
  const seen = new Set<string>();
  return problems.filter((p) => {
    const key = `${p.message}|${p.range?.join(',')}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
