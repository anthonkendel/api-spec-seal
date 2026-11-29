/**
 * Editor navigation: go to definition / hover for `$ref`, and jumping from a JSON
 * pointer (preview click, outline item) to the source.
 *
 * Nothing here touches the network. Remote refs are reported, never fetched.
 */
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Document } from 'yaml';
import { isRefPathAllowed } from './analyzer';
import { SUPPORTED_LANGUAGE_IDS } from './detect';
import { locatePointer, parseSource, pointerForAnchors, refAt, refOfNode, splitRef, unescapePointer, type Located, type Range } from './sourceIndex';
import { isAllowedRefFileType, MAX_REF_FILE_BYTES } from './specLoader';

const HOVER_MAX_LINES = 30;

export const REF_LANGUAGES: vscode.DocumentSelector = [...SUPPORTED_LANGUAGE_IDS].map((language) => ({ language }));

export type RefTarget =
  | { kind: 'found'; document: vscode.TextDocument; pointer: string; located?: Located }
  | { kind: 'remote'; ref: string }
  | { kind: 'missing'; reason: string };

export class Navigator implements vscode.Disposable {
  private readonly parsed = new Map<string, { version: number; doc: Document }>();
  private readonly disposables: vscode.Disposable[] = [
    vscode.workspace.onDidCloseTextDocument((d) => this.parsed.delete(d.uri.toString())),
  ];

  /** Parsed YAML/JSON (with source ranges) for a document, cached per version. */
  parse(document: vscode.TextDocument): Document {
    const key = document.uri.toString();
    const hit = this.parsed.get(key);
    if (hit && hit.version === document.version) return hit.doc;
    const doc = parseSource(document.getText());
    this.parsed.set(key, { version: document.version, doc });
    return doc;
  }

  async resolveRef(from: vscode.TextDocument, ref: string): Promise<RefTarget> {
    const { file, pointer, remote } = splitRef(ref);
    if (remote) return { kind: 'remote', ref };
    let document = from;
    if (file) {
      const uri = resolveFileRef(from.uri, file);
      if (!uri) return { kind: 'missing', reason: 'Relative references need a saved file.' };
      // Same rules as the preview: never load arbitrary files (e.g. ~/.ssh/id_rsa) just
      // because a spec references them. Opening a document notifies every extension.
      if (!isAllowedRefFileType(uri.path)) return { kind: 'missing', reason: 'Only .yaml, .yml and .json files are followed.' };
      if (uri.scheme !== 'file' || !isRefPathAllowed(from.uri, uri.fsPath)) {
        return { kind: 'missing', reason: `${file} is outside the workspace (see "apiSpecSeal.refs.allowOutsideWorkspace").` };
      }
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        if (stat.size > MAX_REF_FILE_BYTES) return { kind: 'missing', reason: `${path.basename(uri.path)} is larger than 10 MB.` };
        document = await vscode.workspace.openTextDocument(uri);
      } catch {
        return { kind: 'missing', reason: `File not found: ${file}` };
      }
    }
    const located = locatePointer(this.parse(document), pointer);
    if (pointer && !located) return { kind: 'missing', reason: `"#${pointer}" not found in ${path.basename(document.uri.path)}.` };
    return { kind: 'found', document, pointer, located };
  }

  /**
   * Shows the source for a pointer in `uri`. When the target is just `{ $ref: <other file> }`
   * (a multi-file spec), follows it so the user lands on the real definition.
   */
  async revealPointer(uri: vscode.Uri, pointer: string): Promise<boolean> {
    let document = await vscode.workspace.openTextDocument(uri);
    let located = locatePointer(this.parse(document), pointer);
    if (!located) return false;
    const ref = refOfNode(located.node);
    if (ref && splitRef(ref).file) {
      const target = await this.resolveRef(document, ref);
      if (target.kind === 'found') {
        document = target.document;
        located = target.located ?? { valueRange: [0, 0], fullRange: [0, 0], node: undefined };
      }
    }
    await revealRange(document, located.keyRange ?? [located.valueRange[0], located.valueRange[0]]);
    return true;
  }

  /** Maps anchors from the preview (what was clicked) to the source and shows it. */
  async revealAnchors(uri: vscode.Uri, anchors: string[]): Promise<boolean> {
    const document = await vscode.workspace.openTextDocument(uri);
    let root: unknown;
    try {
      root = this.parse(document).toJS({ maxAliasCount: 100 });
    } catch {
      return false;
    }
    const pointer = pointerForAnchors(root, anchors);
    return pointer !== undefined && this.revealPointer(uri, pointer);
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
    this.parsed.clear();
  }
}

function resolveFileRef(from: vscode.Uri, file: string): vscode.Uri | undefined {
  let decoded = file;
  try {
    decoded = decodeURIComponent(file);
  } catch {
    /* keep as-is */
  }
  if (/^file:/i.test(file)) return vscode.Uri.parse(file);
  if (path.isAbsolute(decoded) || /^[a-zA-Z]:[\\/]/.test(decoded)) return vscode.Uri.file(decoded);
  if (from.scheme === 'untitled') return undefined;
  return vscode.Uri.joinPath(from, '..', decoded.replace(/\\/g, '/'));
}

/** Selects `range` in an editor for the document, reusing a visible one if there is one. */
export async function revealRange(document: vscode.TextDocument, range: Range): Promise<void> {
  const selection = new vscode.Range(document.positionAt(range[0]), document.positionAt(range[1]));
  const visible = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === document.uri.toString());
  const editor = await vscode.window.showTextDocument(document, {
    viewColumn: visible?.viewColumn ?? vscode.ViewColumn.One,
    selection,
    preserveFocus: false,
  });
  editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

const toRange = (document: vscode.TextDocument, [start, end]: Range) => new vscode.Range(document.positionAt(start), document.positionAt(end));

export class RefDefinitionProvider implements vscode.DefinitionProvider {
  constructor(private readonly navigator: Navigator) {}

  async provideDefinition(document: vscode.TextDocument, position: vscode.Position): Promise<vscode.LocationLink[] | undefined> {
    if (!document.lineAt(position.line).text.includes('$ref')) return undefined;
    const at = refAt(this.navigator.parse(document), document.offsetAt(position));
    if (!at) return undefined;
    const target = await this.navigator.resolveRef(document, at.ref);
    if (target.kind !== 'found') return undefined;
    const t = target.document;
    const full = target.located ? toRange(t, target.located.fullRange) : new vscode.Range(0, 0, 0, 0);
    const select = target.located ? toRange(t, target.located.keyRange ?? target.located.valueRange) : full;
    return [{ originSelectionRange: toRange(document, at.range), targetUri: t.uri, targetRange: full, targetSelectionRange: select }];
  }
}

export class RefHoverProvider implements vscode.HoverProvider {
  constructor(private readonly navigator: Navigator) {}

  async provideHover(document: vscode.TextDocument, position: vscode.Position): Promise<vscode.Hover | undefined> {
    if (!document.lineAt(position.line).text.includes('$ref')) return undefined;
    const at = refAt(this.navigator.parse(document), document.offsetAt(position));
    if (!at) return undefined;
    const target = await this.navigator.resolveRef(document, at.ref);
    // Spec content is untrusted: plain text and code blocks only, no command links or HTML.
    const md = new vscode.MarkdownString();
    if (target.kind === 'remote') {
      md.appendText('Remote reference, not fetched: this extension never accesses the network.');
    } else if (target.kind === 'missing') {
      md.appendText(`⚠ ${target.reason}`);
    } else {
      const t = target.document;
      const name = unescapePointer(target.pointer.split('/').pop() ?? '') || path.basename(t.uri.path);
      const where = t === document ? `#${target.pointer}` : vscode.workspace.asRelativePath(t.uri, false) + (target.pointer ? `#${target.pointer}` : '');
      md.appendMarkdown('**');
      md.appendText(name);
      md.appendMarkdown('** · ');
      md.appendText(where);
      if (target.located) md.appendCodeblock(snippet(t, target.located.fullRange), /\.json$/i.test(t.uri.path) ? 'json' : 'yaml');
    }
    return new vscode.Hover(md, toRange(document, at.range));
  }
}

function snippet(document: vscode.TextDocument, [start, end]: Range): string {
  const startPos = document.positionAt(start);
  const endLine = document.positionAt(end).line;
  const lines: string[] = [];
  for (let line = startPos.line; line <= endLine && lines.length <= HOVER_MAX_LINES; line++) {
    lines.push(document.lineAt(line).text);
  }
  const truncated = lines.length > HOVER_MAX_LINES;
  if (truncated) lines.length = HOVER_MAX_LINES;
  while (lines.length > 1 && lines[lines.length - 1].trim() === '') lines.pop();
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)![0].length));
  const body = lines.map((l) => l.slice(Number.isFinite(indent) ? indent : 0)).join('\n');
  return truncated ? `${body}\n…` : body;
}
