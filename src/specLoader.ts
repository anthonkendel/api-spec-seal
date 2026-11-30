/**
 * Parses, bundles and validates an OpenAPI / Swagger document.
 *
 * This module deliberately has no dependency on the `vscode` API so it can be
 * unit-tested in plain Node. All file-system access goes through the injected
 * `readFile` / `isPathAllowed` callbacks, which is where the security policy
 * (workspace-only, no network) is enforced.
 */
import * as path from 'node:path';
import { openapi as officialSchemas } from '@apidevtools/openapi-schemas';
import type { ErrorObject, ValidateFunction } from 'ajv';
import Ajv2020 from 'ajv/dist/2020';
import AjvDraft04 from 'ajv-draft-04';
import { Document, isMap, isScalar, LineCounter, parseDocument, type Node as YamlNode } from 'yaml';
import { describeVersion, detectSpec, type DetectedSpec } from './detect';
import { bundleRefs } from './refBundler';
import { semanticProblems } from './rules';
import { escapePointer, HTTP_METHODS, isObj as isPlainObject, locatePointer, unescapePointer } from './sourceIndex';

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

/** Versions with an official JSON schema. Anything else is rendered but not schema-validated. */
const VALIDATABLE = /^(2\.0|3\.0\.[0-4]|3\.1\.[0-2])$/;
const MAX_REPORTED_SCHEMA_ERRORS = 25;

/**
 * File rules for local `$ref`s, shared by the preview's resolver and editor navigation
 * (where a file is allowed is decided by `isRefPathAllowed` in analyzer.ts).
 */
export const MAX_REF_FILE_BYTES = 10 * 1024 * 1024;
const ALLOWED_REF_EXTENSIONS = new Set(['.yaml', '.yml', '.json']);
export const isAllowedRefFileType = (filePath: string): boolean => ALLOWED_REF_EXTENSIONS.has(path.extname(filePath).toLowerCase());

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

  // 2. Bundle: inline external file $refs. Only paths that pass denyReason are ever read.
  const bundle = await bundleRefs(root, {
    rootPath: options.filePath ?? path.join(path.sep, 'untitled', 'openapi.yaml'),
    deny: (fsPath) => denyReason(fsPath, options),
    readFile: options.readFile,
  });
  const refProblems = bundle.issues.map((issue): Problem => ({
    message: issue.message,
    severity: issue.severity,
    range: locatePointer(doc, `${issue.at}/$ref`)?.valueRange ?? rangeForPointer(doc, issue.at),
    source: 'refs',
  }));
  problems.push(...dedupe(refProblems));
  result.dependencies = bundle.dependencies;
  result.spec = bundle.spec;
  result.operationCount = countOperations(bundle.spec);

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
      problems.push(...validate(bundle.spec, result.detected, doc));
    }
    problems.push(...semanticProblems(bundle.spec, doc));
  }

  return result;
}

/** Validates against the official OpenAPI / Swagger JSON schema. */
function validate(spec: Record<string, unknown>, detected: DetectedSpec, doc: Document): Problem[] {
  let check: ValidateFunction;
  try {
    check = schemaValidator(detected);
  } catch (err) {
    return [{ message: `Schema validation unavailable: ${errorMessage(err)}`, severity: 'info', range: versionRange(doc), source: 'schema' }];
  }
  if (check(spec)) return [];
  return pickMostSpecific(check.errors ?? [])
    .slice(0, MAX_REPORTED_SCHEMA_ERRORS)
    .map((e) => {
      const pointer = e.instancePath ?? '';
      const where = pointer ? unescapePointer(pointer) : '(root)';
      const extraKey = typeof e.params?.additionalProperty === 'string' ? (e.params.additionalProperty as string) : undefined;
      return {
        message: `${where} ${e.message ?? 'is invalid'}${extraKey ? `: "${extraKey}"` : ''}`,
        severity: 'error' as const,
        range: rangeForPointer(doc, pointer, extraKey),
        source: 'schema' as const,
      };
    });
}

const validators = new Map<string, ValidateFunction>();

/** Compiled once per schema version: Swagger 2.0 and OpenAPI 3.0 use draft-04, 3.1 uses 2020-12. */
function schemaValidator(detected: DetectedSpec): ValidateFunction {
  const key = detected.kind === 'swagger' ? 'v2' : detected.version.startsWith('3.1') ? 'v31' : 'v3';
  let check = validators.get(key);
  if (!check) {
    // Formats are not checked: `format` is open-ended in OpenAPI.
    const options = { allErrors: true, strict: false, validateFormats: false };
    check = key === 'v31' ? new Ajv2020(options).compile(openApi31Schema()) : new AjvDraft04(options).compile(key === 'v2' ? officialSchemas.v2 : officialSchemas.v3);
    validators.set(key, check);
  }
  return check;
}

/**
 * Ajv mishandles the `$dynamicRef` in the 3.1 schema (OAI/OpenAPI-Specification#2689,
 * ajv-validator/ajv#1573), so point the schema slots at the plain schema definition instead
 * (the same workaround swagger-parser uses).
 */
function openApi31Schema(): object {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const schema = structuredClone(officialSchemas.v31) as any;
  const plain = schema.$defs.schema;
  delete plain.$dynamicAnchor;
  schema.$defs.components.properties.schemas.additionalProperties = plain;
  schema.$defs.header.dependentSchemas.schema.properties.schema = plain;
  schema.$defs['media-type'].properties.schema = plain;
  schema.$defs.parameter.properties.schema = plain;
  return schema;
}

/** AJV reports every failed branch of oneOf/anyOf; keep only the deepest error per location prefix. */
function pickMostSpecific(errors: ErrorObject[]): ErrorObject[] {
  const seen = new Set<string>();
  const sorted = [...errors].sort((a, b) => (b.instancePath?.length ?? 0) - (a.instancePath?.length ?? 0));
  const kept: ErrorObject[] = [];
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
  if (!isAllowedRefFileType(target)) {
    return `External $ref blocked: only .yaml, .yml and .json files may be referenced (${target}).`;
  }
  if (!options.isPathAllowed(target)) {
    return `External $ref blocked: ${target} is outside the workspace (see "apiSpecSeal.refs.allowOutsideWorkspace").`;
  }
  return undefined;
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

/** Best effort: the deepest existing key along `pointer`, else the `openapi`/`swagger` key. */
export function rangeForPointer(doc: Document, pointer: string, childKey?: string): [number, number] {
  const segments = pointer.split('/').slice(1);
  if (childKey) segments.push(escapePointer(childKey));
  for (let n = segments.length; n > 0; n--) {
    const hit = locatePointer(doc, `/${segments.slice(0, n).join('/')}`);
    if (hit) return hit.keyRange ?? hit.valueRange;
  }
  return versionRange(doc);
}

function versionRange(doc: Document): [number, number] {
  if (isMap(doc.contents)) {
    const pair = doc.contents.items.find((p) => isScalar(p.key) && (p.key.value === 'openapi' || p.key.value === 'swagger'));
    const r = (pair?.key as YamlNode | undefined)?.range;
    if (r) return [r[0], r[1]];
  }
  return [0, 0];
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

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
