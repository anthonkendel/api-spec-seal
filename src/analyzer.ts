import * as path from 'node:path';
import * as vscode from 'vscode';
import { detectSpec, SUPPORTED_LANGUAGE_IDS } from './detect';
import { loadSpec, type LoadResult } from './specLoader';

const MAX_REF_FILE_BYTES = 10 * 1024 * 1024;

/**
 * Shared, cached analysis of OpenAPI documents, used by both the preview panels
 * and the diagnostics provider so each edit is parsed once.
 */
export class Analyzer implements vscode.Disposable {
  private readonly cache = new Map<string, { version: number; result: Promise<LoadResult> }>();
  private readonly onDidInvalidateEmitter = new vscode.EventEmitter<vscode.Uri>();
  /** Fires when a document needs re-analysis because a file it references changed. */
  readonly onDidInvalidate = this.onDidInvalidateEmitter.event;
  private readonly disposables: vscode.Disposable[] = [];

  constructor() {
    const watcher = vscode.workspace.createFileSystemWatcher('**/*.{yaml,yml,json}');
    const onDepChanged = (uri: vscode.Uri) => this.invalidateDependents(uri.fsPath);
    this.disposables.push(
      watcher,
      watcher.onDidChange(onDepChanged),
      watcher.onDidCreate(onDepChanged),
      watcher.onDidDelete(onDepChanged),
      // Unsaved edits in a referenced file should also refresh the root spec.
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document.uri.scheme === 'file') this.invalidateDependents(e.document.uri.fsPath, e.document.uri.toString());
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => this.cache.delete(doc.uri.toString())),
      this.onDidInvalidateEmitter,
    );
  }

  static isCandidate(document: vscode.TextDocument): boolean {
    return SUPPORTED_LANGUAGE_IDS.has(document.languageId) && detectSpec(document.getText()) !== undefined;
  }

  analyze(document: vscode.TextDocument): Promise<LoadResult> {
    const key = document.uri.toString();
    const cached = this.cache.get(key);
    if (cached && cached.version === document.version) {
      return cached.result;
    }
    const result = this.run(document);
    this.cache.set(key, { version: document.version, result });
    return result;
  }

  private async run(document: vscode.TextDocument): Promise<LoadResult> {
    const cfg = vscode.workspace.getConfiguration('apiSpecSeal', document.uri);
    const trusted = vscode.workspace.isTrusted;
    const filePath = document.uri.scheme === 'file' ? document.uri.fsPath : undefined;

    return loadSpec(document.getText(), {
      filePath,
      resolveExternalRefs: trusted && cfg.get<boolean>('refs.resolveExternal', true),
      validate: cfg.get<boolean>('validation.enabled', true),
      isPathAllowed: (fsPath) => isRefPathAllowed(document.uri, fsPath),
      readFile: async (fsPath) => {
        const uri = vscode.Uri.file(fsPath);
        const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
        if (open) return open.getText();
        const stat = await vscode.workspace.fs.stat(uri);
        if (stat.size > MAX_REF_FILE_BYTES) {
          throw new Error(`Referenced file is larger than 10 MB: ${fsPath}`);
        }
        return new TextDecoder('utf-8').decode(await vscode.workspace.fs.readFile(uri));
      },
    });
  }

  private invalidateDependents(changedPath: string, excludeKey?: string): void {
    for (const [key, entry] of this.cache) {
      if (key === excludeKey) continue;
      void entry.result.then((r) => {
        if (r.dependencies.some((d) => samePath(d, changedPath))) {
          this.cache.delete(key);
          this.onDidInvalidateEmitter.fire(vscode.Uri.parse(key));
        }
      });
    }
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
    this.cache.clear();
  }
}

/**
 * The one policy for which local files a spec may pull in, used by the preview's $ref
 * resolver and by editor navigation (hover / go to definition / go to source):
 * inside the workspace folders (or next to the spec when no folder is open), unless the
 * user opted in to more in a trusted workspace.
 */
export function isRefPathAllowed(specUri: vscode.Uri, fsPath: string): boolean {
  const trusted = vscode.workspace.isTrusted;
  if (trusted && vscode.workspace.getConfiguration('apiSpecSeal', specUri).get<boolean>('refs.allowOutsideWorkspace', false)) return true;
  const folders = vscode.workspace.workspaceFolders;
  if (folders && folders.length > 0) {
    return vscode.workspace.getWorkspaceFolder(vscode.Uri.file(fsPath)) !== undefined;
  }
  // No folder open: allow files next to (or below) the spec only.
  return specUri.scheme === 'file' && isInside(fsPath, path.dirname(specUri.fsPath));
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
