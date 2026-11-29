import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Analyzer } from './analyzer';
import type { Navigator } from './navigation';
import { buildHtml, RENDERERS, sanitizeOrigins, type RendererId, type WebviewConfig } from './html';

export const VIEW_TYPE = 'apiSpecSeal';
const RENDERER_STATE_KEY = 'apiSpecSeal.rendererByDocument';

interface PanelState {
  documentUri?: string;
  renderer?: RendererId;
}

export interface RenderReport {
  renderer: RendererId;
  textLength: number;
  error?: string;
}

class Preview implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  /** Last render report from the webview, used for diagnostics and integration tests. */
  lastReport: RenderReport | undefined;
  /** What was under the mouse at the last right-click, for the "Go to Source" context menu. */
  lastContextAnchors: string[] = [];
  private ready = false;
  private updateTimer: NodeJS.Timeout | undefined;
  private updateVersion = 0;
  private readonly onDisposeEmitter = new vscode.EventEmitter<void>();
  readonly onDispose = this.onDisposeEmitter.event;

  constructor(
    readonly panel: vscode.WebviewPanel,
    readonly documentUri: vscode.Uri,
    public renderer: RendererId,
    private readonly extensionUri: vscode.Uri,
    private readonly analyzer: Analyzer,
    private readonly navigator: Navigator,
  ) {
    panel.iconPath = vscode.Uri.joinPath(extensionUri, 'media', 'preview-icon.svg');
    this.disposables.push(
      panel.onDidDispose(() => this.dispose()),
      panel.webview.onDidReceiveMessage((msg: { type: string; href?: string; anchors?: unknown } & Partial<RenderReport>) => {
        if (msg.type === 'rendered') {
          this.lastReport = { renderer: msg.renderer as RendererId, textLength: Number(msg.textLength) || 0, error: msg.error ?? undefined };
        } else if (msg.type === 'ready') {
          this.ready = true;
          void this.update();
        } else if (msg.type === 'goToSource') {
          void this.goToSource(toAnchors(msg.anchors));
        } else if (msg.type === 'context') {
          this.lastContextAnchors = toAnchors(msg.anchors);
        } else if (msg.type === 'openLink' && msg.href && /^(https?|mailto):/i.test(msg.href)) {
          // VS Code shows its own "open external link?" confirmation for untrusted domains.
          void vscode.env.openExternal(vscode.Uri.parse(msg.href));
        }
      }),
    );
    this.render();
  }

  /** (Re)builds the webview HTML: on creation, renderer switch or settings change. */
  render(): void {
    this.ready = false;
    this.lastReport = undefined;
    const webview = this.panel.webview;
    const dist = vscode.Uri.joinPath(this.extensionUri, 'dist');
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    webview.options = {
      enableScripts: true,
      enableForms: false,
      enableCommandUris: false,
      // Only the extension's own bundled assets can be loaded. Nothing from the workspace.
      localResourceRoots: [dist, media],
    };
    const cfg = vscode.workspace.getConfiguration('apiSpecSeal', this.documentUri);
    const trusted = vscode.workspace.isTrusted;
    const config: WebviewConfig = {
      renderer: this.renderer,
      theme: cfg.get('theme', 'auto'),
      tryItOut: trusted && cfg.get('tryItOut.enabled', false),
      scalarLayout: cfg.get('scalar.layout', 'modern'),
      documentUri: this.documentUri.toString(),
      doubleClickToSource: cfg.get('preview.doubleClickToShowSource', true),
    };
    webview.html = buildHtml({
      cspSource: webview.cspSource,
      asset: (p) => webview.asWebviewUri(vscode.Uri.joinPath(p === 'preview.css' ? media : dist, p)).toString(),
      config,
      allowRemoteImages: cfg.get('allowRemoteImages', false),
      allowedOrigins: sanitizeOrigins(cfg.get('tryItOut.allowedOrigins', [])),
    });
    this.updateTitle();
  }

  async goToSource(anchors: string[]): Promise<boolean> {
    const found = anchors.length > 0 && (await this.navigator.revealAnchors(this.documentUri, anchors));
    if (!found) vscode.window.setStatusBarMessage('$(info) ApiSpecSeal: no source location for that part of the preview', 3000);
    return found;
  }

  setRenderer(renderer: RendererId): void {
    if (renderer === this.renderer) return;
    this.renderer = renderer;
    this.render();
  }

  scheduleUpdate(): void {
    const delay = vscode.workspace.getConfiguration('apiSpecSeal', this.documentUri).get('updateDelay', 300);
    clearTimeout(this.updateTimer);
    this.updateTimer = setTimeout(() => void this.update(), delay);
  }

  async update(): Promise<void> {
    if (!this.ready) return;
    const version = ++this.updateVersion;
    let document: vscode.TextDocument;
    try {
      document = await vscode.workspace.openTextDocument(this.documentUri);
    } catch {
      void this.panel.webview.postMessage({ type: 'error', message: `Cannot open ${this.documentUri.fsPath}` });
      return;
    }
    const result = await this.analyzer.analyze(document);
    if (version !== this.updateVersion) return; // a newer update superseded this one

    const fatal = result.problems.find((p) => p.severity === 'error' && (p.source === 'parser' || !result.spec));
    if (!result.spec) {
      void this.panel.webview.postMessage({ type: 'error', message: fatal ? `⚠ ${fatal.message} — showing last valid version.` : 'Unable to parse document.' });
      return;
    }
    void this.panel.webview.postMessage({ type: 'update', spec: result.spec, version });
  }

  reveal(column?: vscode.ViewColumn): void {
    this.panel.reveal(column, false);
  }

  private updateTitle(): void {
    this.panel.title = `Preview ${path.basename(this.documentUri.path)} · ${RENDERERS[this.renderer].label}`;
  }

  dispose(): void {
    clearTimeout(this.updateTimer);
    this.onDisposeEmitter.fire();
    this.onDisposeEmitter.dispose();
    this.disposables.forEach((d) => d.dispose());
    this.panel.dispose();
  }
}

/** Anchors come from the webview: accept only a short list of short strings. */
function toAnchors(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((a): a is string => typeof a === 'string' && a.length <= 1000).slice(0, 50);
}

export class PreviewManager implements vscode.Disposable, vscode.WebviewPanelSerializer<PanelState> {
  private readonly previews = new Set<Preview>();
  private activePreview: Preview | undefined;
  private readonly activateEmitter = new vscode.EventEmitter<vscode.Uri>();
  /** Fires with the document URI when a preview panel becomes active. */
  readonly onDidActivate = this.activateEmitter.event;
  private readonly disposables: vscode.Disposable[] = [this.activateEmitter];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly analyzer: Analyzer,
    private readonly navigator: Navigator,
  ) {
    this.disposables.push(
      vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, this),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (!vscode.workspace.getConfiguration('apiSpecSeal', e.document.uri).get('livePreview', true)) return;
        this.forDocument(e.document.uri).forEach((p) => p.scheduleUpdate());
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => this.forDocument(doc.uri).forEach((p) => p.scheduleUpdate())),
      analyzer.onDidInvalidate((uri) => this.forDocument(uri).forEach((p) => p.scheduleUpdate())),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('apiSpecSeal')) this.previews.forEach((p) => p.render());
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.previews.forEach((p) => p.render())),
    );
  }

  get active(): Preview | undefined {
    return this.activePreview;
  }

  async show(documentUri: vscode.Uri, toSide: boolean): Promise<void> {
    const existing = this.forDocument(documentUri)[0];
    const column = toSide ? vscode.ViewColumn.Beside : vscode.window.activeTextEditor?.viewColumn ?? vscode.ViewColumn.Active;
    if (existing) {
      existing.reveal(existing.panel.viewColumn ?? column);
      return;
    }
    const panel = vscode.window.createWebviewPanel(VIEW_TYPE, 'ApiSpecSeal Preview', { viewColumn: column, preserveFocus: toSide }, {
      enableScripts: true,
      retainContextWhenHidden: true,
      enableFindWidget: true,
    });
    this.track(new Preview(panel, documentUri, this.rendererFor(documentUri), this.context.extensionUri, this.analyzer, this.navigator));
  }

  async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: PanelState | undefined): Promise<void> {
    if (!state?.documentUri) {
      panel.dispose();
      return;
    }
    const uri = vscode.Uri.parse(state.documentUri);
    this.track(new Preview(panel, uri, state.renderer ?? this.rendererFor(uri), this.context.extensionUri, this.analyzer, this.navigator));
  }

  setRenderer(renderer: RendererId, preview = this.activePreview): void {
    if (!preview) return;
    preview.setRenderer(renderer);
    const map = this.context.workspaceState.get<Record<string, RendererId>>(RENDERER_STATE_KEY, {});
    void this.context.workspaceState.update(RENDERER_STATE_KEY, { ...map, [preview.documentUri.toString()]: renderer });
  }

  refresh(preview = this.activePreview): void {
    preview?.render();
  }

  private rendererFor(uri: vscode.Uri): RendererId {
    const remembered = this.context.workspaceState.get<Record<string, RendererId>>(RENDERER_STATE_KEY, {})[uri.toString()];
    if (remembered && remembered in RENDERERS) return remembered;
    const configured = vscode.workspace.getConfiguration('apiSpecSeal', uri).get<RendererId>('defaultRenderer', 'scalar');
    return configured in RENDERERS ? configured : 'scalar';
  }

  private forDocument(uri: vscode.Uri): Preview[] {
    const key = uri.toString();
    return [...this.previews].filter((p) => p.documentUri.toString() === key);
  }

  private track(preview: Preview): void {
    this.previews.add(preview);
    this.activePreview = preview;
    preview.panel.onDidChangeViewState((e) => {
      if (e.webviewPanel.active) {
        this.activePreview = preview;
        this.activateEmitter.fire(preview.documentUri);
      }
    });
    preview.onDispose(() => {
      this.previews.delete(preview);
      if (this.activePreview === preview) this.activePreview = undefined;
    });
  }

  dispose(): void {
    this.previews.forEach((p) => p.dispose());
    this.disposables.forEach((d) => d.dispose());
  }
}
