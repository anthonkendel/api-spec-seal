import assert from 'node:assert/strict';
import { readFileSync, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { detectSpec } from '../src/detect';
import { buildCsp, sanitizeOrigins } from '../src/html';
import { loadSpec, type LoadOptions } from '../src/specLoader';

const examples = path.resolve(__dirname, '..', 'examples');
const workspace = path.resolve(__dirname, '..');

function options(filePath: string, overrides: Partial<LoadOptions> = {}): LoadOptions {
  const reads: string[] = [];
  return {
    filePath,
    resolveExternalRefs: true,
    validate: true,
    isPathAllowed: (p) => !path.relative(workspace, p).startsWith('..'),
    readFile: async (p) => {
      reads.push(p);
      return fs.readFile(p, 'utf8');
    },
    ...overrides,
  };
}

async function load(file: string, overrides: Partial<LoadOptions> = {}) {
  const filePath = path.join(examples, file);
  return loadSpec(readFileSync(filePath, 'utf8'), options(filePath, overrides));
}

test('detects OpenAPI and Swagger by content', () => {
  assert.deepEqual(detectSpec('openapi: 3.1.0\ninfo: {}'), { kind: 'openapi', version: '3.1.0' });
  assert.deepEqual(detectSpec('"openapi": "3.0.3"\n'), { kind: 'openapi', version: '3.0.3' });
  assert.deepEqual(detectSpec('{\n  "swagger": "2.0",\n  "info": {}\n}'), { kind: 'swagger', version: '2.0' });
  assert.deepEqual(detectSpec('# comment\nswagger: "2.0"'), { kind: 'swagger', version: '2.0' });
  assert.equal(detectSpec('name: my-app\nversion: 1.0.0'), undefined);
  // Nested keys are not top-level documents.
  assert.equal(detectSpec('foo:\n  openapi: 3.0.0'), undefined);
  assert.equal(detectSpec('{"name": "pkg", "version": "1.0.0"}'), undefined);
});

test('OpenAPI 3.0 YAML example is valid', async () => {
  const r = await load('seal-sanctuary-openapi-3.0.yaml');
  assert.deepEqual(r.problems, []);
  assert.equal(r.detected?.version, '3.0.3');
  assert.equal(r.operationCount, 17);
  assert.ok(r.spec);
});

test('Swagger 2.0 JSON example is valid', async () => {
  const r = await load('seal-sanctuary-swagger-2.0.json');
  assert.deepEqual(r.problems, []);
  assert.equal(r.detected?.kind, 'swagger');
  assert.equal(r.operationCount, 5);
});

test('multi-file spec: external refs are inlined and tracked as dependencies', async () => {
  const r = await load('multi-file/openapi.yaml');
  assert.deepEqual(r.problems, []);
  assert.equal(r.operationCount, 5); // 4 paths ops + 1 webhook
  const deps = r.dependencies.map((d) => path.relative(examples, d).split(path.sep).join('/')).sort();
  assert.deepEqual(deps, ['multi-file/schemas/author.yaml', 'multi-file/schemas/book.yaml', 'multi-file/schemas/common.yaml']);
  const json = JSON.stringify(r.spec);
  assert.ok(!/"\$ref":"\.\//.test(json), 'no external refs should remain after bundling');
});

test('invalid spec: reports schema and semantic errors with source locations', async () => {
  const filePath = path.join(examples, 'invalid-spec.yaml');
  const text = readFileSync(filePath, 'utf8');
  const r = await loadSpec(text, options(filePath));
  assert.ok(r.spec, 'still produces a spec for preview');
  const errors = r.problems.filter((p) => p.severity === 'error');
  assert.ok(errors.length > 0);
  const versionError = errors.find((e) => /version/.test(e.message));
  assert.ok(versionError, `expected a missing 'version' error, got: ${errors.map((e) => e.message).join(' | ')}`);
  assert.equal(text.slice(versionError.range![0], versionError.range![1]), 'info');
});

test('schema errors are found for Swagger 2.0, OpenAPI 3.0 and 3.1', async () => {
  const cases: Array<[string, string]> = [
    ['swagger: "2.0"\ninfo: {title: t}\npaths: {}\n', 'info'],
    ['openapi: 3.0.3\ninfo: {title: t, version: "1"}\npaths: {}\ncomponents:\n  schemas:\n    A: {type: object, nullable: maybe}\n', 'nullable'],
    ['openapi: 3.1.0\ninfo: {title: t, version: "1"}\npaths:\n  /a:\n    get:\n      responses:\n        "200": {content: {}}\n', '"200"'],
  ];
  for (const [text, at] of cases) {
    const r = await loadSpec(text, options(path.join(examples, 'x.yaml')));
    const errors = r.problems.filter((p) => p.source === 'schema');
    assert.ok(errors.length > 0, `${text}: no schema errors`);
    assert.equal(text.slice(errors[0].range![0], errors[0].range![1]), at, errors.map((e) => e.message).join(' | '));
  }
});

test('semantic errors are reported once the schema is valid', async () => {
  const filePath = path.join(examples, 'invalid-spec.yaml');
  const text = readFileSync(filePath, 'utf8').replace('  title: Broken API', '  title: Broken API\n  version: 1.0.0');
  const r = await loadSpec(text, options(filePath));
  const messages = r.problems.map((p) => p.message);
  const dup = r.problems.find((p) => p.message.includes('Duplicate operationId "listItems"'));
  assert.ok(dup, messages.join(' | '));
  assert.equal(text.slice(dup.range![0], dup.range![1]), 'operationId');
  assert.ok(messages.some((m) => m.includes('Path parameter "{id}"')), messages.join(' | '));
});

test('unresolved local $refs are reported at the $ref', async () => {
  const text = "openapi: 3.0.3\ninfo: {title: t, version: '1'}\npaths:\n  /a:\n    get:\n      responses:\n        '200':\n          description: ok\n          content:\n            application/json:\n              schema:\n                $ref: '#/components/schemas/Nope'\n";
  const r = await loadSpec(text, options(path.join(examples, 'x.yaml')));
  const unresolved = r.problems.filter((p) => p.message.includes('Unresolved $ref'));
  assert.equal(unresolved.length, 1, r.problems.map((p) => p.message).join(' | '));
  assert.equal(text.slice(unresolved[0].range![0], unresolved[0].range![1]), "'#/components/schemas/Nope'");
  assert.ok(!r.problems.some((p) => /missing \$ref pointer/i.test(p.message)));
});

test('YAML syntax errors are reported with positions and no spec', async () => {
  const r = await loadSpec('openapi: 3.0.0\ninfo:\n  title: x\n   version: [1\n', options('/tmp/x.yaml'));
  assert.equal(r.spec, undefined);
  assert.ok(r.problems.length > 0);
  assert.equal(r.problems[0].source, 'parser');
  assert.ok(r.problems[0].range);
});

test('security: remote, outside-workspace and non-spec refs are never read', async () => {
  const reads: string[] = [];
  const r = await load('security-demo.yaml', {
    readFile: async (p) => {
      reads.push(p);
      return fs.readFile(p, 'utf8');
    },
  });
  assert.deepEqual(reads, [], 'no file may be read');
  assert.ok(r.spec, 'preview still renders');
  const warnings = r.problems.filter((p) => p.source === 'refs').map((p) => p.message).join('\n');
  assert.match(warnings, /Remote \$ref blocked|outside the workspace|only \.yaml/);
});

test('security: each blocked ref kind produces its own reason', async () => {
  const base = path.join(examples, 'x.yaml');
  const mk = (ref: string) => `openapi: 3.1.0\ninfo: {title: t, version: '1'}\npaths: {}\ncomponents:\n  schemas:\n    A:\n      $ref: '${ref}'\n`;
  const remote = await loadSpec(mk('https://example.com/a.yaml'), options(base));
  assert.match(remote.problems.map((p) => p.message).join('\n'), /Remote \$ref blocked|could not resolve/i);
  const outside = await loadSpec(mk('../../../../../../etc/hosts.yaml'), options(base));
  assert.match(outside.problems.map((p) => p.message).join('\n'), /outside the workspace/);
  const ext = await loadSpec(mk('../README.md'), options(base));
  assert.match(ext.problems.map((p) => p.message).join('\n'), /only \.yaml, \.yml and \.json/);
  const disabled = await loadSpec(mk('./multi-file/schemas/author.yaml'), options(base, { resolveExternalRefs: false }));
  assert.match(disabled.problems.map((p) => p.message).join('\n'), /disabled/);
  const untitled = await loadSpec(mk('./a.yaml'), options(base, { filePath: undefined }));
  assert.match(untitled.problems.map((p) => p.message).join('\n'), /unsaved/);
});

test('OpenAPI 3.2 renders but is reported as not schema-validated', async () => {
  const r = await load('openapi-3.2.yaml');
  assert.ok(r.spec);
  assert.equal(r.problems.length, 1);
  assert.equal(r.problems[0].severity, 'info');
  assert.equal(r.operationCount, 2);
});

test('YAML alias bombs are rejected', async () => {
  const bomb = ['openapi: 3.0.0', 'a: &a ["x","x","x","x","x","x","x","x","x"]'];
  for (let i = 0; i < 8; i++) {
    const prev = String.fromCharCode(97 + i);
    const next = String.fromCharCode(98 + i);
    bomb.push(`${next}: &${next} [*${prev},*${prev},*${prev},*${prev},*${prev},*${prev},*${prev},*${prev},*${prev}]`);
  }
  const r = await loadSpec(bomb.join('\n'), options('/tmp/bomb.yaml'));
  assert.equal(r.spec, undefined);
  assert.match(r.problems[0].message, /alias/i);
});

test('CSP blocks all network access by default', () => {
  const csp = buildCsp({ cspSource: 'vscode-resource:', nonce: 'abc', allowRemoteImages: false, allowedOrigins: ['http://localhost:*'], tryItOut: false });
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /script-src 'nonce-abc'(;|$)/);
  assert.doesNotMatch(csp, /unsafe-eval/);
  assert.doesNotMatch(csp, /img-src[^;]*https:/);
});

test('CSP only opens explicitly allowed origins for Try it out', () => {
  const csp = buildCsp({ cspSource: 'x', nonce: 'n', allowRemoteImages: true, allowedOrigins: ['https://api.example.com', 'http://localhost:*'], tryItOut: true });
  assert.match(csp, /connect-src https:\/\/api\.example\.com http:\/\/localhost:\*/);
  assert.match(csp, /img-src[^;]*https:/);
});

test('origin sanitizer rejects CSP injection', () => {
  assert.deepEqual(sanitizeOrigins(['https://ok.example.com', "* 'unsafe-eval'", 'https://x.com; script-src *', '*', 'javascript:alert(1)', 42]), ['https://ok.example.com']);
});
