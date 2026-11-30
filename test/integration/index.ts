/**
 * Integration smoke test, run inside a real VS Code instance:
 *   npm run test:integration
 * Exercises activation, commands, diagnostics and the preview webview.
 */
import assert from 'node:assert/strict';
import * as path from 'node:path';
import * as vscode from 'vscode';

const examples = path.resolve(__dirname, '..', '..', 'examples');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => T | undefined | false, what: string, timeout = 15000): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const v = fn();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function previewTabs(): vscode.Tab[] {
  return vscode.window.tabGroups.all
    .flatMap((g) => g.tabs)
    .filter((t) => t.input instanceof vscode.TabInputWebview && t.input.viewType.includes('apiSpecSeal'));
}

const tests: Array<[string, () => Promise<void>]> = [
  ['extension activates for an OpenAPI YAML file', async () => {
    const doc = await vscode.workspace.openTextDocument(path.join(examples, 'seal-sanctuary-openapi-3.0.yaml'));
    await vscode.window.showTextDocument(doc);
    const ext = vscode.extensions.all.find((e) => e.packageJSON.name === 'api-spec-seal');
    assert.ok(ext, 'extension is installed');
    await waitFor(() => ext.isActive, 'activation');
    const commands = await vscode.commands.getCommands(true);
    for (const c of ['apiSpecSeal.showPreview', 'apiSpecSeal.showPreviewToSide', 'apiSpecSeal.switchRenderer', 'apiSpecSeal.validate', 'apiSpecSeal.goToSource']) {
      assert.ok(commands.includes(c), `command ${c} registered`);
    }
  }],
  ['valid example spec has no diagnostics', async () => {
    const uri = vscode.Uri.file(path.join(examples, 'seal-sanctuary-openapi-3.0.yaml'));
    await sleep(1500);
    assert.deepEqual(vscode.languages.getDiagnostics(uri).map((d) => d.message), []);
  }],
  ['preview opens to the side', async () => {
    await vscode.commands.executeCommand('apiSpecSeal.showPreviewToSide');
    await waitFor(() => previewTabs()[0], 'preview tab');
    // The title is set right after creation; the tab model picks it up asynchronously.
    const label = /seal-sanctuary-openapi-3\.0\.yaml · Scalar/;
    await waitFor(() => previewTabs().some((t) => label.test(t.label)), 'preview tab title', 5000).catch(() => undefined);
    assert.match(previewTabs()[0]?.label ?? '', label);
  }],
  ['every renderer actually draws inside the VS Code webview', async () => {
    // The most recently opened preview is the command target.
    for (const [command, renderer] of [['apiSpecSeal.useRedoc', 'redoc'], ['apiSpecSeal.useSwaggerUi', 'swagger-ui'], ['apiSpecSeal.useScalar', 'scalar']]) {
      await vscode.commands.executeCommand(command);
      const start = Date.now();
      let last: { renderer: string; textLength: number; error?: string } | undefined;
      while (Date.now() - start < 20000) {
        last = await vscode.commands.executeCommand('apiSpecSeal._renderReport');
        if (last && last.renderer === renderer) break;
        await sleep(200);
      }
      assert.ok(last && last.renderer === renderer, `${renderer} reported back (got ${JSON.stringify(last)})`);
      assert.equal(last.error, undefined, `${renderer} error: ${last.error}`);
      assert.ok(last.textLength > 300, `${renderer} rendered content: ${JSON.stringify(last)}`);
      console.log(`      ${renderer}: rendered ${last.textLength} chars`);
    }
    assert.ok(previewTabs().find((t) => t.label.includes('Scalar')), 'title reflects renderer');
  }],
  ['running the preview command again reuses the panel', async () => {
    const doc = await vscode.workspace.openTextDocument(path.join(examples, 'seal-sanctuary-openapi-3.0.yaml'));
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
    await vscode.commands.executeCommand('apiSpecSeal.showPreviewToSide');
    await sleep(500);
    assert.equal(previewTabs().length, 1);
  }],
  ['invalid spec reports diagnostics at the right lines', async () => {
    const file = path.join(examples, 'invalid-spec.yaml');
    const doc = await vscode.workspace.openTextDocument(file);
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
    const diags = await waitFor(() => {
      const d = vscode.languages.getDiagnostics(doc.uri);
      return d.length > 0 && d;
    }, 'diagnostics');
    const version = diags.find((d) => /version/.test(d.message));
    assert.ok(version, diags.map((d) => d.message).join(' | '));
    assert.equal(doc.getText(version.range), 'info');
  }],
  ['editing a document updates diagnostics live (unsaved)', async () => {
    const doc = await vscode.workspace.openTextDocument({ language: 'yaml', content: "openapi: 3.0.3\ninfo:\n  title: t\n  version: '1'\npaths: {}\n" });
    const editor = await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
    await sleep(1200);
    assert.equal(vscode.languages.getDiagnostics(doc.uri).length, 0);
    await editor.edit((e) => e.insert(new vscode.Position(5, 0), 'components:\n  schemas:\n    A:\n      $ref: "#/components/schemas/Missing"\n'));
    const diags = await waitFor(() => {
      const d = vscode.languages.getDiagnostics(doc.uri);
      return d.length > 0 && d;
    }, 'diagnostics after edit');
    assert.ok(diags.some((d) => d.message.includes('Unresolved $ref')), diags.map((d) => d.message).join(' | '));
  }],
  ['Ctrl+click on a $ref jumps into the referenced file', async () => {
    const doc = await vscode.workspace.openTextDocument(path.join(examples, 'multi-file', 'openapi.yaml'));
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
    const pos = doc.positionAt(doc.getText().indexOf("'./schemas/book.yaml#/Genre'") + 3);
    const links = await vscode.commands.executeCommand<vscode.LocationLink[]>('vscode.executeDefinitionProvider', doc.uri, pos);
    const link = links.find((l) => l.targetUri.path.endsWith('/schemas/book.yaml'));
    assert.ok(link, JSON.stringify(links));
    const target = await vscode.workspace.openTextDocument(link.targetUri);
    assert.equal(target.getText(link.targetSelectionRange), 'Genre');
  }],
  ['Ctrl+click on a local $ref jumps within the file', async () => {
    const doc = await vscode.workspace.openTextDocument(path.join(examples, 'seal-sanctuary-openapi-3.0.yaml'));
    const pos = doc.positionAt(doc.getText().indexOf('#/components/schemas/Seal') + 3);
    const links = await vscode.commands.executeCommand<vscode.LocationLink[]>('vscode.executeDefinitionProvider', doc.uri, pos);
    const link = links.find((l) => l.targetUri.toString() === doc.uri.toString());
    assert.ok(link, JSON.stringify(links));
    assert.equal(doc.getText(link.targetSelectionRange), 'Seal');
  }],
  ['hovering a $ref shows the target', async () => {
    const doc = await vscode.workspace.openTextDocument(path.join(examples, 'multi-file', 'openapi.yaml'));
    const pos = doc.positionAt(doc.getText().indexOf("'./schemas/book.yaml#/Genre'") + 3);
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', doc.uri, pos);
    const text = hovers.flatMap((h) => h.contents.map((c) => (typeof c === 'string' ? c : c.value))).join('\n');
    assert.match(text, /Genre/);
    assert.match(text, /enum: \[fiction, non-fiction, poetry, technical\]/);
  }],
  ['hover and Ctrl+click never load remote, outside-workspace or non-YAML targets', async () => {
    const doc = await vscode.workspace.openTextDocument(path.join(examples, 'security-demo.yaml'));
    const cases: Array<[string, RegExp]> = [
      ["'https://example.com/schemas/secret.yaml'", /Remote reference, not fetched/],
      ["'../../../../../../../../etc/hosts.yaml'", /outside the workspace/],
      ["'../README.md'", /Only \.yaml, \.yml and \.json/],
    ];
    for (const [needle, expected] of cases) {
      const pos = doc.positionAt(doc.getText().indexOf(needle) + 3);
      const hovers = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', doc.uri, pos);
      // appendText() escapes the raw markdown (spaces become &nbsp;, punctuation gets backslashes).
      const text = hovers.flatMap((h) => h.contents.map((c) => (typeof c === 'string' ? c : c.value))).join('\n').replace(/&nbsp;/g, ' ').replace(/\\(.)/g, '$1');
      assert.match(text, expected, `${needle}: ${JSON.stringify(text)}`);
      const links = await vscode.commands.executeCommand<vscode.LocationLink[]>('vscode.executeDefinitionProvider', doc.uri, pos);
      assert.equal(links.length, 0, `${needle} must not be followed`);
    }
    const opened = vscode.workspace.textDocuments.map((d) => d.uri.path);
    assert.ok(!opened.some((p) => p.endsWith('/README.md') || p.endsWith('/etc/hosts.yaml')), opened.join('\n'));
  }],
  ['outline view lists the active spec', async () => {
    const doc = await vscode.workspace.openTextDocument(path.join(examples, 'seal-sanctuary-openapi-3.0.yaml'));
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
    await sleep(400);
    const lines = await vscode.commands.executeCommand<string[]>('apiSpecSeal._outlineSnapshot');
    assert.ok(lines.some((l) => /^Paths \(\d+ · 17 ops\)$/.test(l)), lines.join('\n'));
    assert.ok(lines.some((l) => /^\s+GET \(Get a seal by ID\.\)$/.test(l)), lines.join('\n'));
  }],
  ['go to source from the preview selects the operation', async () => {
    const uri = vscode.Uri.file(path.join(examples, 'seal-sanctuary-openapi-3.0.yaml'));
    await vscode.commands.executeCommand('apiSpecSeal.showPreviewToSide', uri);
    await sleep(500);
    // What Scalar reports for a double-click on "GET /seals/{sealId}".
    const ok = await vscode.commands.executeCommand('apiSpecSeal.goToSource', { anchors: ['scalar:tag/seals/GET/seals/{sealId}'] });
    assert.equal(ok, true);
    const editor = vscode.window.activeTextEditor!;
    assert.equal(editor.document.uri.toString(), uri.toString());
    assert.equal(editor.document.getText(editor.selection), 'get');
    // Lands on `get:` inside the /seals/{sealId} block (after its path-level parameters).
    // Split on CRLF too: Windows checkouts have CRLF line endings.
    const pathLine = editor.document.getText().split(/\r?\n/).indexOf('  /seals/{sealId}:');
    const offset = editor.selection.start.line - pathLine;
    assert.ok(pathLine >= 0 && offset > 0 && offset <= 3, `get: is ${offset} lines below /seals/{sealId}:`);
  }],
  ['go to source follows a schema into its own file', async () => {
    const uri = vscode.Uri.file(path.join(examples, 'multi-file', 'openapi.yaml'));
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), vscode.ViewColumn.One);
    await vscode.commands.executeCommand('apiSpecSeal.showPreviewToSide', uri);
    await waitFor(() => previewTabs().some((t) => t.label.includes('openapi.yaml')), 'multi-file preview');
    await sleep(500);
    // Swagger UI's model anchor for components.schemas.Book, which is a $ref to schemas/book.yaml.
    const ok = await vscode.commands.executeCommand('apiSpecSeal.goToSource', { anchors: ['schema:Book'] });
    assert.equal(ok, true);
    const editor = vscode.window.activeTextEditor!;
    assert.match(editor.document.uri.path, /\/schemas\/book\.yaml$/);
    assert.equal(editor.document.getText(editor.selection), 'Book');
  }],
  ['non-OpenAPI YAML gets no diagnostics', async () => {
    const doc = await vscode.workspace.openTextDocument({ language: 'yaml', content: 'name: not-an-api\nversion: 1\n' });
    await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
    await sleep(1000);
    assert.equal(vscode.languages.getDiagnostics(doc.uri).length, 0);
  }],
];

export async function run(): Promise<void> {
  const failures: string[] = [];
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`  ✔ ${name}`);
    } catch (err) {
      console.log(`  ✖ ${name}\n      ${err instanceof Error ? err.message : String(err)}`);
      failures.push(name);
    }
  }
  console.log(`\n${tests.length - failures.length}/${tests.length} integration tests passed`);
  if (failures.length) throw new Error(`${failures.length} integration test(s) failed`);
}
