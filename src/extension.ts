import * as path from 'node:path';
import * as vscode from 'vscode';
import { Analyzer } from './analyzer';
import { describeVersion, detectSpec, SUPPORTED_LANGUAGE_IDS } from './detect';
import { RENDERERS, type RendererId } from './html';
import { Navigator, REF_LANGUAGES, RefDefinitionProvider, RefHoverProvider, revealRange } from './navigation';
import { OutlineProvider, REVEAL_COMMAND } from './outline';
import { PreviewManager } from './preview';
import type { LoadResult, Problem } from './specLoader';

const CONTEXT_KEY = 'apiSpecSeal.isOpenApi';

export function activate(context: vscode.ExtensionContext): void {
  const analyzer = new Analyzer();
  const navigator = new Navigator();
  const previews = new PreviewManager(context, analyzer, navigator);
  const outline = new OutlineProvider(navigator);
  const diagnostics = vscode.languages.createDiagnosticCollection('apiSpecSeal');
  const status = vscode.window.createStatusBarItem('apiSpecSeal.status', vscode.StatusBarAlignment.Right, 100);
  status.name = 'ApiSpecSeal';
  context.subscriptions.push(
    analyzer,
    navigator,
    previews,
    outline,
    diagnostics,
    status,
    vscode.languages.registerDefinitionProvider(REF_LANGUAGES, new RefDefinitionProvider(navigator)),
    vscode.languages.registerHoverProvider(REF_LANGUAGES, new RefHoverProvider(navigator)),
    // Focusing a preview shows its spec in the outline.
    previews.onDidActivate(async (uri) => outline.showDocument(await vscode.workspace.openTextDocument(uri))),
  );

  // -------------------------------------------------------------------------
  // Diagnostics + status bar
  // -------------------------------------------------------------------------
  const timers = new Map<string, NodeJS.Timeout>();

  const analyzeAndReport = async (document: vscode.TextDocument): Promise<void> => {
    if (!Analyzer.isCandidate(document)) {
      diagnostics.delete(document.uri);
      return;
    }
    const result = await analyzer.analyze(document);
    if (document.isClosed) return;
    const enabled = vscode.workspace.getConfiguration('apiSpecSeal', document.uri).get('validation.enabled', true);
    diagnostics.set(document.uri, enabled ? toDiagnostics(document, result.problems) : []);
    if (vscode.window.activeTextEditor?.document === document) updateStatus(document, result);
  };

  const schedule = (document: vscode.TextDocument): void => {
    const key = document.uri.toString();
    clearTimeout(timers.get(key));
    const delay = vscode.workspace.getConfiguration('apiSpecSeal', document.uri).get('updateDelay', 300);
    timers.set(key, setTimeout(() => void analyzeAndReport(document), delay));
  };

  const updateStatus = (document: vscode.TextDocument | undefined, result?: LoadResult): void => {
    const detected = document && SUPPORTED_LANGUAGE_IDS.has(document.languageId) ? detectSpec(document.getText()) : undefined;
    void vscode.commands.executeCommand('setContext', CONTEXT_KEY, detected !== undefined);
    if (!detected || !document) {
      status.hide();
      return;
    }
    const errors = result?.problems.filter((p) => p.severity === 'error').length ?? 0;
    const ops = result ? ` · ${result.operationCount} op${result.operationCount === 1 ? '' : 's'}` : '';
    status.text = `${errors > 0 ? '$(error)' : '$(book)'} ${describeVersion(detected)}${ops}`;
    status.tooltip = new vscode.MarkdownString(
      `**${result?.title ?? path.basename(document.uri.path)}**\n\n` +
        (errors > 0 ? `${errors} problem(s) found — see the Problems panel.\n\n` : 'No problems found.\n\n') +
        'Click to open the preview (`Ctrl+K V`).',
    );
    status.command = 'apiSpecSeal.showPreviewToSide';
    status.backgroundColor = errors > 0 ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
    status.show();
  };

  const onActiveEditor = (editor: vscode.TextEditor | undefined): void => {
    updateStatus(editor?.document);
    if (editor && Analyzer.isCandidate(editor.document)) void analyzeAndReport(editor.document);
  };

  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(onActiveEditor),
    vscode.workspace.onDidOpenTextDocument((d) => Analyzer.isCandidate(d) && schedule(d)),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (SUPPORTED_LANGUAGE_IDS.has(e.document.languageId)) schedule(e.document);
    }),
    vscode.workspace.onDidCloseTextDocument((d) => {
      diagnostics.delete(d.uri);
      clearTimeout(timers.get(d.uri.toString()));
      timers.delete(d.uri.toString());
    }),
    analyzer.onDidInvalidate(async (uri) => {
      const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === uri.toString());
      if (doc) schedule(doc);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('apiSpecSeal')) vscode.workspace.textDocuments.forEach((d) => Analyzer.isCandidate(d) && schedule(d));
    }),
    { dispose: () => timers.forEach((t) => clearTimeout(t)) },
  );

  // Analyse open specs only after activate() returns: VS Code counts everything that runs
  // before then as activation time, and at startup other extensions wait for it.
  const startup = setTimeout(() => {
    vscode.workspace.textDocuments.forEach((d) => Analyzer.isCandidate(d) && schedule(d));
    onActiveEditor(vscode.window.activeTextEditor);
  }, 0);
  context.subscriptions.push({ dispose: () => clearTimeout(startup) });

  // -------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------
  const resolveTarget = async (uri?: vscode.Uri): Promise<vscode.Uri | undefined> => {
    const target = uri instanceof vscode.Uri ? uri : vscode.window.activeTextEditor?.document.uri ?? previews.active?.documentUri;
    if (!target) {
      void vscode.window.showWarningMessage('Open an OpenAPI or Swagger file to preview it.');
      return undefined;
    }
    const doc = await vscode.workspace.openTextDocument(target);
    if (!detectSpec(doc.getText())) {
      void vscode.window.showWarningMessage(`${path.basename(target.path)} does not look like an OpenAPI or Swagger document (no top-level "openapi" or "swagger" field).`);
      return undefined;
    }
    return target;
  };

  const pickRenderer = async (): Promise<RendererId | undefined> => {
    const current = previews.active?.renderer;
    const items = (Object.keys(RENDERERS) as RendererId[]).map((id) => ({
      id,
      label: `${id === current ? '$(check) ' : ''}${RENDERERS[id].label}`,
      description: RENDERERS[id].description,
    }));
    return (await vscode.window.showQuickPick(items, { title: 'ApiSpecSeal: Preview Renderer', placeHolder: 'Choose how to render the specification' }))?.id;
  };

  const register = (id: string, fn: (...args: any[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  register('apiSpecSeal.showPreview', async (uri?: vscode.Uri) => {
    const target = await resolveTarget(uri);
    if (target) await previews.show(target, false);
  });
  register('apiSpecSeal.showPreviewToSide', async (uri?: vscode.Uri) => {
    const target = await resolveTarget(uri);
    if (target) await previews.show(target, true);
  });
  register('apiSpecSeal.switchRenderer', async () => {
    if (!previews.active) {
      const target = await resolveTarget();
      if (!target) return;
      await previews.show(target, true);
    }
    const choice = await pickRenderer();
    if (choice) previews.setRenderer(choice);
  });
  register('apiSpecSeal.useScalar', () => previews.setRenderer('scalar'));
  register('apiSpecSeal.useSwaggerUi', () => previews.setRenderer('swagger-ui'));
  register('apiSpecSeal.useRedoc', () => previews.setRenderer('redoc'));
  register('apiSpecSeal.refresh', () => previews.refresh());
  register('apiSpecSeal.showSource', async () => {
    const uri = previews.active?.documentUri;
    if (!uri) return;
    const visible = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri.toString());
    await vscode.window.showTextDocument(uri, { viewColumn: visible?.viewColumn ?? vscode.ViewColumn.One });
  });
  // From the preview's right-click menu. Tests (and keybindings) may pass { anchors } directly.
  register('apiSpecSeal.goToSource', async (arg?: { anchors?: unknown }) => {
    const preview = previews.active;
    if (!preview) return false;
    const anchors = Array.isArray(arg?.anchors) ? arg.anchors.filter((a): a is string => typeof a === 'string') : preview.lastContextAnchors;
    return preview.goToSource(anchors);
  });
  // Internal (not contributed to the palette).
  register(REVEAL_COMMAND, async (uri: vscode.Uri, start: number, end: number) => {
    await revealRange(await vscode.workspace.openTextDocument(uri), [start, end]);
  });
  register('apiSpecSeal._renderReport', () => previews.active?.lastReport);
  register('apiSpecSeal._outlineSnapshot', () => outline.snapshot());
  register('apiSpecSeal.validate', async () => {
    const doc = vscode.window.activeTextEditor?.document;
    if (!doc || !Analyzer.isCandidate(doc)) {
      void vscode.window.showWarningMessage('Open an OpenAPI or Swagger file to validate it.');
      return;
    }
    const result = await analyzer.analyze(doc);
    diagnostics.set(doc.uri, toDiagnostics(doc, result.problems));
    const errors = result.problems.filter((p) => p.severity === 'error').length;
    const warnings = result.problems.filter((p) => p.severity === 'warning').length;
    if (errors + warnings === 0) {
      void vscode.window.showInformationMessage(`✓ ${result.title ?? path.basename(doc.uri.path)} is valid (${result.operationCount} operations).`);
    } else {
      const open = await vscode.window.showWarningMessage(`${errors} error(s), ${warnings} warning(s) found.`, 'Show Problems');
      if (open) void vscode.commands.executeCommand('workbench.actions.view.problems');
    }
  });
}

function toDiagnostics(document: vscode.TextDocument, problems: Problem[]): vscode.Diagnostic[] {
  return problems.map((p) => {
    const [start, end] = p.range ?? [0, 0];
    const startPos = document.positionAt(start);
    let endPos = document.positionAt(Math.max(start, end));
    if (endPos.isEqual(startPos)) endPos = document.lineAt(startPos.line).range.end;
    const severity =
      p.severity === 'error' ? vscode.DiagnosticSeverity.Error : p.severity === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information;
    const diagnostic = new vscode.Diagnostic(new vscode.Range(startPos, endPos), p.message, severity);
    diagnostic.source = `ApiSpecSeal(${p.source})`;
    return diagnostic;
  });
}

export function deactivate(): void {
  /* everything is disposed via context.subscriptions */
}
