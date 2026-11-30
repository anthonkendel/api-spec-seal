import assert from 'node:assert/strict';
import * as path from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { bundleRefs, type BundleOptions } from '../src/refBundler';
import { resolvePointer } from '../src/sourceIndex';

const dir = path.resolve('/specs');
const at = (p: string) => path.join(dir, p);
/** `p` relative to `dir`, with `/` separators on every platform. */
const rel = (p: string) => path.relative(dir, p).split(path.sep).join('/');

/** Bundles `root` against an in-memory file system; records every read. */
async function bundle(root: string, files: Record<string, string>, overrides: Partial<BundleOptions> = {}) {
  const reads: string[] = [];
  const result = await bundleRefs(parse(root), {
    rootPath: at('openapi.yaml'),
    deny: () => undefined,
    readFile: async (p) => {
      reads.push(rel(p));
      const text = files[rel(p)];
      if (text === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return text;
    },
    ...overrides,
  });
  return { ...result, reads };
}

const refsIn = (value: unknown): string[] => JSON.stringify(value).match(/"\$ref":"[^"]*"/g) ?? [];

test('inlines each external target once and points later uses at it', async () => {
  const r = await bundle(
    `
paths:
  /a:
    get: {responses: {'200': {description: ok, content: {application/json: {schema: {$ref: './pet.yaml#/Pet'}}}}}}
components:
  schemas:
    Pet: {$ref: './pet.yaml#/Pet'}
    Tag: {$ref: './pet.yaml#/Pet/properties/tag'}
`,
    { 'pet.yaml': 'Pet:\n  type: object\n  properties:\n    tag: {type: string}\n' },
  );
  assert.deepEqual(r.issues, []);
  // Components are visited first, so the definition lands there.
  assert.deepEqual(resolvePointer(r.spec, '/components/schemas/Pet'), { type: 'object', properties: { tag: { type: 'string' } } });
  assert.deepEqual(refsIn(r.spec).sort(), ['"$ref":"#/components/schemas/Pet"', '"$ref":"#/components/schemas/Pet/properties/tag"']);
  assert.deepEqual(r.reads, ['pet.yaml'], 'each file is read once');
  assert.deepEqual(r.dependencies, [at('pet.yaml')]);
});

test('refs inside a referenced file resolve against that file', async () => {
  const r = await bundle('components:\n  schemas:\n    Book: {$ref: "./schemas/book.yaml#/Book"}\n', {
    'schemas/book.yaml': 'Book:\n  properties:\n    genre: {$ref: "#/Genre"}\n    author: {$ref: "./author.yaml"}\nGenre: {enum: [a, b]}\n',
    'schemas/author.yaml': 'type: object\n',
  });
  assert.deepEqual(r.issues, []);
  assert.deepEqual(resolvePointer(r.spec, '/components/schemas/Book/properties/genre'), { enum: ['a', 'b'] });
  assert.deepEqual(resolvePointer(r.spec, '/components/schemas/Book/properties/author'), { type: 'object' });
  assert.deepEqual(r.reads.sort(), ['schemas/author.yaml', 'schemas/book.yaml']);
});

test('circular refs across files become internal refs', async () => {
  const r = await bundle('components:\n  schemas:\n    Node: {$ref: "./node.yaml"}\n', {
    'node.yaml': 'type: object\nproperties:\n  next: {$ref: "./node.yaml"}\n',
  });
  assert.deepEqual(r.issues, []);
  assert.deepEqual(resolvePointer(r.spec, '/components/schemas/Node/properties/next'), { $ref: '#/components/schemas/Node' });
});

test('local refs in the root stay as they are; refs to the root by file name become local', async () => {
  const r = await bundle('components:\n  schemas:\n    A: {$ref: "#/components/schemas/B"}\n    B: {$ref: "./openapi.yaml#/components/schemas/C"}\n    C: {type: string}\n', {});
  assert.deepEqual(r.reads, []);
  assert.deepEqual(resolvePointer(r.spec, '/components/schemas/A'), { $ref: '#/components/schemas/B' });
  assert.deepEqual(resolvePointer(r.spec, '/components/schemas/B'), { $ref: '#/components/schemas/C' });
});

test('3.1 summary/description next to $ref override the target', async () => {
  const r = await bundle('components:\n  schemas:\n    A: {$ref: "./a.yaml", description: Mine}\n', { 'a.yaml': 'type: string\ndescription: Theirs\n' });
  assert.deepEqual(resolvePointer(r.spec, '/components/schemas/A'), { type: 'string', description: 'Mine' });
});

test('problems are reported at the root $ref that led to them', async () => {
  const r = await bundle(
    `
components:
  schemas:
    Missing: {$ref: './missing.yaml'}
    NoPointer: {$ref: './a.yaml#/Nope'}
    Nested: {$ref: './b.yaml'}
    Remote: {$ref: 'https://example.com/x.yaml'}
`,
    { 'a.yaml': 'Yes: {}\n', 'b.yaml': 'properties:\n  x: {$ref: "./missing.yaml"}\n' },
  );
  const byAt = Object.fromEntries(r.issues.map((i) => [i.at, i.message]));
  assert.match(byAt['/components/schemas/Missing'], /Could not read \$ref \.\/missing\.yaml: file not found/);
  assert.match(byAt['/components/schemas/NoPointer'], /Unresolved \$ref: \.\/a\.yaml#\/Nope/);
  assert.match(byAt['/components/schemas/Nested'], /missing\.yaml: file not found/);
  assert.match(byAt['/components/schemas/Remote'], /Remote \$ref blocked/);
  // Unresolvable refs are left in place, so the preview still renders.
  assert.deepEqual(resolvePointer(r.spec, '/components/schemas/Missing'), { $ref: './missing.yaml' });
});

test('denied paths are never read, also when reached from another file', async () => {
  const r = await bundle('components:\n  schemas:\n    A: {$ref: "./a.yaml"}\n    S: {$ref: "../secret.yaml"}\n', { 'a.yaml': 'properties:\n  s: {$ref: "../secret.yaml"}\n' }, {
    deny: (p) => (p.startsWith(dir + path.sep) ? undefined : `blocked ${p}`),
  });
  assert.deepEqual(r.reads, ['a.yaml']);
  assert.equal(r.issues.filter((i) => i.message.startsWith('blocked')).length, 2);
  assert.ok(!r.dependencies.some((d) => d.includes('secret')));
});

test('alias bombs in referenced files are rejected', async () => {
  const bomb = ['a: &a [x, x, x, x, x, x, x, x, x]'];
  for (let i = 0; i < 8; i++) {
    const prev = String.fromCharCode(97 + i);
    const next = String.fromCharCode(98 + i);
    bomb.push(`${next}: &${next} [*${prev}, *${prev}, *${prev}, *${prev}, *${prev}, *${prev}, *${prev}, *${prev}, *${prev}]`);
  }
  const r = await bundle('components:\n  schemas:\n    A: {$ref: "./bomb.yaml"}\n', { 'bomb.yaml': bomb.join('\n') });
  assert.equal(r.issues.length, 1);
  assert.match(r.issues[0].message, /alias/i);
});
