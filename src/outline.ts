/**
 * "ApiSpecSeal" outline view in the Explorer: info, servers, tags, paths/operations, webhooks and
 * components of the active spec. Clicking an item jumps to the source; the selection
 * follows the cursor while the view is visible.
 */
import * as path from 'node:path';
import * as vscode from 'vscode';
import { detectSpec, SUPPORTED_LANGUAGE_IDS } from './detect';
import type { Navigator } from './navigation';
import { buildOutline, outlinePathAt, type OutlineNode } from './sourceIndex';

export const OUTLINE_VIEW_ID = 'apiSpecSeal.outline';
const CONTEXT_KEY = 'apiSpecSeal.outlineAvailable';
export const REVEAL_COMMAND = 'apiSpecSeal._revealOffset';

const METHOD_COLORS: Record<string, string> = {
  get: 'charts.blue',
  post: 'charts.green',
  put: 'charts.orange',
  patch: 'charts.yellow',
  delete: 'charts.red',
};

const COMPONENT_ICONS: Record<string, string> = {
  schemas: 'symbol-structure',
  definitions: 'symbol-structure',
  parameters: 'symbol-parameter',
  responses: 'reply',
  requestBodies: 'symbol-event',
  examples: 'note',
  headers: 'symbol-field',
  links: 'link',
  callbacks: 'call-outgoing',
  pathItems: 'symbol-key',
  mediaTypes: 'file-media',
};

const GROUP_ICONS: Record<string, string> = {
  '/servers': 'server-environment',
  '/tags': 'tag',
  '/paths': 'list-tree',
  '/webhooks': 'radio-tower',
  '/components': 'symbol-class',
};

export class OutlineProvider implements vscode.TreeDataProvider<OutlineNode>, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<OutlineNode | undefined>();
  readonly onDidChangeTreeData = this.changeEmitter.event;
  private readonly view: vscode.TreeView<OutlineNode>;
  private readonly disposables: vscode.Disposable[] = [];
  private document: vscode.TextDocument | undefined;
  private nodes: OutlineNode[] = [];
  private readonly parents = new WeakMap<OutlineNode, OutlineNode>();
  private refreshTimer: NodeJS.Timeout | undefined;
  private followTimer: NodeJS.Timeout | undefined;
  private startupTimer: NodeJS.Timeout | undefined;

  constructor(private readonly navigator: Navigator) {
    this.view = vscode.window.createTreeView(OUTLINE_VIEW_ID, { treeDataProvider: this, showCollapseAll: true });
    this.disposables.push(
      this.view,
      this.changeEmitter,
      vscode.window.onDidChangeActiveTextEditor((e) => this.onActiveEditor(e)),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document === this.document) this.scheduleRefresh();
      }),
      vscode.workspace.onDidCloseTextDocument((d) => {
        if (d === this.document) this.setDocument(undefined);
      }),
      vscode.window.onDidChangeTextEditorSelection((e) => {
        if (e.textEditor.document === this.document) this.scheduleFollow(e.textEditor);
      }),
      this.view.onDidChangeVisibility((e) => {
        const editor = vscode.window.activeTextEditor;
        if (e.visible && editor && editor.document === this.document) this.scheduleFollow(editor);
      }),
    );
    // Build the first tree after activation, not during it (parsing a large spec takes a while).
    this.startupTimer = setTimeout(() => {
      if (!this.document) this.onActiveEditor(vscode.window.activeTextEditor);
    }, 0);
  }

  /** Shows the outline for a document, e.g. when its preview becomes active. */
  showDocument(document: vscode.TextDocument): void {
    if (document !== this.document) this.setDocument(document);
  }

  /** Flat list of "label (description)" lines; used by integration tests. */
  snapshot(): string[] {
    const lines: string[] = [];
    const walk = (nodes: OutlineNode[], depth: number) => {
      for (const n of nodes) {
        lines.push(`${'  '.repeat(depth)}${n.label}${n.description ? ` (${n.description})` : ''}`);
        if (n.children) walk(n.children, depth + 1);
      }
    };
    walk(this.nodes, 0);
    return lines;
  }

  private onActiveEditor(editor: vscode.TextEditor | undefined): void {
    // A focused webview (e.g. the preview) has no text editor: keep showing the last spec.
    if (!editor) return;
    const doc = editor.document;
    const isSpec = SUPPORTED_LANGUAGE_IDS.has(doc.languageId) && detectSpec(doc.getText()) !== undefined;
    this.setDocument(isSpec ? doc : undefined);
  }

  private setDocument(document: vscode.TextDocument | undefined): void {
    this.document = document;
    this.rebuild();
    this.view.description = document ? path.basename(document.uri.path) : undefined;
    void vscode.commands.executeCommand('setContext', CONTEXT_KEY, document !== undefined);
  }

  private scheduleRefresh(): void {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => this.rebuild(), 300);
  }

  private rebuild(): void {
    this.nodes = this.document ? buildOutline(this.navigator.parse(this.document)) : [];
    const link = (nodes: OutlineNode[], parent?: OutlineNode) => {
      for (const n of nodes) {
        if (parent) this.parents.set(n, parent);
        if (n.children) link(n.children, n);
      }
    };
    link(this.nodes);
    this.changeEmitter.fire(undefined);
  }

  private scheduleFollow(editor: vscode.TextEditor): void {
    if (!this.view.visible) return;
    clearTimeout(this.followTimer);
    this.followTimer = setTimeout(() => {
      const trail = outlinePathAt(this.nodes, editor.document.offsetAt(editor.selection.active));
      const target = trail[trail.length - 1];
      const selected = this.view.selection[0];
      if (target && selected?.pointer !== target.pointer) {
        void this.view.reveal(target, { select: true, focus: false, expand: false }).then(undefined, () => undefined);
      }
    }, 200);
  }

  getChildren(element?: OutlineNode): OutlineNode[] {
    return element ? element.children ?? [] : this.nodes;
  }

  getParent(element: OutlineNode): OutlineNode | undefined {
    return this.parents.get(element);
  }

  getTreeItem(node: OutlineNode): vscode.TreeItem {
    const hasChildren = (node.children?.length ?? 0) > 0;
    // Big component groups (other than schemas) start collapsed to keep the view scannable.
    const collapsed = node.kind === 'group' && node.pointer.startsWith('/components/') && !/\/(schemas)$/.test(node.pointer);
    const item = new vscode.TreeItem(
      node.label,
      !hasChildren ? vscode.TreeItemCollapsibleState.None : collapsed ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.Expanded,
    );
    item.id = node.pointer;
    item.description = node.description;
    item.tooltip = node.tooltip;
    item.iconPath = iconFor(node);
    item.contextValue = node.kind;
    if (this.document) {
      item.command = { command: REVEAL_COMMAND, title: 'Go to Source', arguments: [this.document.uri, node.selection[0], node.selection[1]] };
    }
    return item;
  }

  dispose(): void {
    clearTimeout(this.refreshTimer);
    clearTimeout(this.followTimer);
    clearTimeout(this.startupTimer);
    this.disposables.forEach((d) => d.dispose());
  }
}

function iconFor(node: OutlineNode): vscode.ThemeIcon {
  switch (node.kind) {
    case 'operation':
      return new vscode.ThemeIcon('symbol-method', new vscode.ThemeColor(METHOD_COLORS[node.method ?? ''] ?? 'charts.purple'));
    case 'info':
      return new vscode.ThemeIcon('info');
    case 'server':
      return new vscode.ThemeIcon('server');
    case 'tag':
      return new vscode.ThemeIcon('tag');
    case 'path':
      return new vscode.ThemeIcon('symbol-namespace');
    case 'webhook':
      return new vscode.ThemeIcon('radio-tower');
    case 'security':
      return new vscode.ThemeIcon('shield');
    case 'component':
      return new vscode.ThemeIcon(COMPONENT_ICONS[node.componentType ?? ''] ?? 'symbol-property');
    case 'group': {
      const type = node.pointer.split('/').pop() ?? '';
      if (type === 'securitySchemes' || type === 'securityDefinitions') return new vscode.ThemeIcon('shield');
      return new vscode.ThemeIcon(GROUP_ICONS[node.pointer] ?? COMPONENT_ICONS[type] ?? 'folder');
    }
  }
}
