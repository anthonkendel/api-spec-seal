/**
 * Fast, content-based detection of OpenAPI / Swagger documents.
 *
 * We look at the *content*, not the file name, so `api.yaml`, `spec.json`,
 * `petstore.yml`, etc. are all picked up. Only the first chunk of the file is
 * scanned to keep this cheap for very large specs.
 */

const SCAN_LIMIT = 16 * 1024;

// YAML: a top-level (column 0) `openapi:` or `swagger:` key, optionally quoted.
const YAML_ROOT_KEY = /^["']?(openapi|swagger)["']?\s*:\s*["']?(\d+(?:\.\d+)*)/m;
// JSON: `"openapi": "3.1.0"` / `"swagger": "2.0"` anywhere near the top.
const JSON_KEY = /"(openapi|swagger)"\s*:\s*"(\d+(?:\.\d+)*)/;

export type SpecKind = 'openapi' | 'swagger';

export interface DetectedSpec {
  kind: SpecKind;
  version: string;
}

export function detectSpec(text: string): DetectedSpec | undefined {
  const head = text.length > SCAN_LIMIT ? text.slice(0, SCAN_LIMIT) : text;
  const trimmed = head.trimStart();
  const match = trimmed.startsWith('{') ? JSON_KEY.exec(head) : YAML_ROOT_KEY.exec(head) ?? JSON_KEY.exec(head);
  if (!match) {
    return undefined;
  }
  return { kind: match[1] as SpecKind, version: match[2] };
}

export const SUPPORTED_LANGUAGE_IDS = new Set(['yaml', 'json', 'jsonc']);

export function describeVersion(spec: DetectedSpec): string {
  return spec.kind === 'swagger' ? `Swagger ${spec.version}` : `OpenAPI ${spec.version}`;
}
