import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { buildOutline, locatePointer, outlinePathAt, parseSource, pointerForAnchors, refAt, splitRef, type OutlineNode } from '../src/sourceIndex';

const examples = path.resolve(__dirname, '..', 'examples');
const read = (file: string) => readFileSync(path.join(examples, file), 'utf8');
const sanctuary = read('seal-sanctuary-openapi-3.0.yaml');
const sanctuarySpec = parseSource(sanctuary).toJS();
const swagger2 = read('seal-sanctuary-swagger-2.0.json');
const multi = read('multi-file/openapi.yaml');
const multiSpec = parseSource(multi).toJS();

const textAt = (text: string, [s, e]: [number, number]) => text.slice(s, e);

test('refAt finds the $ref under the cursor in YAML and JSON', () => {
  const offset = multi.indexOf("'./schemas/book.yaml#/Genre'") + 5;
  const at = refAt(parseSource(multi), offset);
  assert.equal(at?.ref, './schemas/book.yaml#/Genre');
  assert.equal(textAt(multi, at!.range), "'./schemas/book.yaml#/Genre'");
  // On the `$ref` key itself too.
  const keyOffset = multi.lastIndexOf('$ref', offset);
  assert.equal(refAt(parseSource(multi), keyOffset)?.ref, './schemas/book.yaml#/Genre');
  // Not on an unrelated line.
  assert.equal(refAt(parseSource(multi), multi.indexOf('summary: List books')), undefined);

  const jsonOffset = swagger2.indexOf('"#/definitions/Seal"') + 3;
  assert.equal(refAt(parseSource(swagger2), jsonOffset)?.ref, '#/definitions/Seal');
});

test('splitRef handles local, relative, encoded and remote refs', () => {
  assert.deepEqual(splitRef('#/components/schemas/Pet'), { file: undefined, pointer: '/components/schemas/Pet', remote: false });
  assert.deepEqual(splitRef('./schemas/book.yaml#/Book'), { file: './schemas/book.yaml', pointer: '/Book', remote: false });
  assert.deepEqual(splitRef('./schemas/author.yaml'), { file: './schemas/author.yaml', pointer: '', remote: false });
  assert.equal(splitRef('#/paths/~1pets~1%7Bid%7D').pointer, '/paths/~1pets~1{id}');
  assert.equal(splitRef('https://example.com/s.yaml#/X').remote, true);
  assert.equal(splitRef('file:///tmp/s.yaml#/X').remote, false);
});

test('locatePointer returns exact key and value ranges', () => {
  const doc = parseSource(sanctuary);
  const seal = locatePointer(doc, '/components/schemas/Seal');
  assert.equal(textAt(sanctuary, seal!.keyRange!), 'Seal');
  assert.match(textAt(sanctuary, seal!.fullRange), /^Seal:\r?\n\s+required:/);
  const op = locatePointer(doc, '/paths/~1seals~1{sealId}/get');
  assert.equal(textAt(sanctuary, op!.keyRange!), 'get');
  assert.equal(locatePointer(doc, '/components/schemas/Nope'), undefined);
  assert.equal(locatePointer(doc, '/servers/0') !== undefined, true);
  assert.equal(locatePointer(doc, '/servers/9'), undefined);
  // Whole document.
  assert.equal(locatePointer(doc, '')?.keyRange, undefined);
});

const labels = (nodes: OutlineNode[] | undefined) => (nodes ?? []).map((n) => n.label);

test('outline lists info, tags, paths with operations and components', () => {
  const outline = buildOutline(parseSource(sanctuary));
  assert.deepEqual(labels(outline), ['Seal Sanctuary API', 'Servers', 'Tags', 'Paths', 'Components']);
  const paths = outline.find((n) => n.label === 'Paths')!;
  assert.match(paths.description!, /^\d+ · 17 ops$/);
  const sealById = paths.children!.find((n) => n.label === '/seals/{sealId}')!;
  assert.deepEqual(labels(sealById.children), ['GET', 'PUT', 'DELETE']);
  const get = sealById.children![0];
  assert.equal(get.description, 'Get a seal by ID.');
  assert.equal(get.pointer, '/paths/~1seals~1{sealId}/get');
  assert.equal(textAt(sanctuary, get.selection), 'get');
  const components = outline.find((n) => n.label === 'Components')!;
  assert.deepEqual(labels(components.children), ['Schemas', 'Responses', 'Parameters', 'Security Schemes']);
  assert.ok(labels(components.children![0].children).includes('Seal'));
});

test('outline handles Swagger 2.0 definitions and webhooks with external refs', () => {
  const s2 = buildOutline(parseSource(swagger2));
  assert.ok(labels(s2).includes('Definitions'));
  assert.ok(labels(s2).includes('Security Definitions'));

  const m = buildOutline(parseSource(multi));
  const webhooks = m.find((n) => n.label === 'Webhooks')!;
  assert.deepEqual(labels(webhooks.children), ['bookPublished']);
  assert.deepEqual(labels(webhooks.children![0].children), ['POST']);
  const schemas = m.find((n) => n.label === 'Components')!.children!.find((n) => n.label === 'Schemas')!;
  assert.equal(schemas.children![0].description, '→ ./schemas/book.yaml#/Book');
});

test('outlinePathAt follows the cursor to the deepest entry', () => {
  const outline = buildOutline(parseSource(sanctuary));
  const offset = sanctuary.indexOf('operationId: getSealById');
  assert.deepEqual(labels(outlinePathAt(outline, offset)), ['Paths', '/seals/{sealId}', 'GET']);
});

test('preview anchors from Scalar map to spec pointers', () => {
  const cases: Array<[string[], string | undefined]> = [
    [['scalar:tag/seals/GET/seals/{sealId}'], '/paths/~1seals~1{sealId}/get'],
    [['scalar:tag/seals/PUT/seals/{sealId}.body.name', 'scalar:tag/seals/PUT/seals/{sealId}'], '/paths/~1seals~1{sealId}/put'],
    [['scalar:tag/seals/POST/seals/{sealId}/photo'], '/paths/~1seals~1{sealId}~1photo/post'],
    [['scalar:models/Seal'], '/components/schemas/Seal'],
    [['scalar:tag/sightings'], '/tags/1'],
    [['scalar:description/introduction'], '/info'],
    [['scalar:models'], '/components/schemas'],
    [['scalar:something/unknown'], undefined],
  ];
  for (const [anchors, expected] of cases) assert.equal(pointerForAnchors(sanctuarySpec, anchors), expected, anchors.join(', '));
  assert.equal(pointerForAnchors(multiSpec, ['scalar:webhook/POST/bookpublished']), '/webhooks/bookPublished/post');
});

test('preview anchors from Swagger UI map to spec pointers', () => {
  assert.equal(pointerForAnchors(sanctuarySpec, ['op:get /seals/{sealId}']), '/paths/~1seals~1{sealId}/get');
  assert.equal(pointerForAnchors(sanctuarySpec, ['schema:Seal']), '/components/schemas/Seal');
  assert.equal(pointerForAnchors(sanctuarySpec, ['tag:colonies']), '/tags/2');
  assert.equal(pointerForAnchors(multiSpec, ['op:post bookPublished']), '/webhooks/bookPublished/post');
  const s2 = parseSource(swagger2).toJS();
  assert.equal(pointerForAnchors(s2, ['schema:Seal']), '/definitions/Seal');
});

test('preview anchors from Redoc map to spec pointers', () => {
  assert.equal(pointerForAnchors(sanctuarySpec, ['redoc:/seals/getsealbyid']), '/paths/~1seals~1{sealId}/get');
  assert.equal(pointerForAnchors(sanctuarySpec, ['redoc:/sightings']), '/tags/1');
  assert.equal(pointerForAnchors(sanctuarySpec, ['redoc:/']), '/info');
  assert.equal(pointerForAnchors(multiSpec, ['redoc:/webhooks/paths/bookpublished/post']), '/webhooks/bookPublished/post');
  assert.equal(pointerForAnchors(multiSpec, ['redoc:/books/listbooks']), '/paths/~1books/get');
});

test('anchors are tried nearest first and junk is ignored', () => {
  assert.equal(pointerForAnchors(sanctuarySpec, ['nonsense', 'scalar:tag/seals/GET/nope', 'op:delete /seals/{sealId}', 'tag:seals']), '/paths/~1seals~1{sealId}/delete');
  assert.equal(pointerForAnchors(sanctuarySpec, []), undefined);
  assert.equal(pointerForAnchors('not an object', ['tag:seals']), undefined);
});
