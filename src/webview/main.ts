/**
 * Runs inside the preview webview. Receives the bundled spec from the extension
 * via postMessage and hands it to the selected renderer (Scalar, Swagger UI or Redoc).
 * Every renderer is configured for offline, telemetry-free use; the CSP is the
 * hard guarantee on top of that.
 */

interface VsCodeApi {
  postMessage(message: unknown): void;
  getState<T>(): T | undefined;
  setState<T>(state: T): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

type RendererId = 'scalar' | 'swagger-ui' | 'redoc';
interface Config {
  renderer: RendererId;
  theme: 'auto' | 'light' | 'dark';
  tryItOut: boolean;
  scalarLayout: 'modern' | 'classic';
  documentUri: string;
  doubleClickToSource: boolean;
}
type Spec = Record<string, unknown>;
type InboundMessage =
  | { type: 'update'; spec: Spec; version: number }
  | { type: 'error'; message: string }
  | { type: 'clearError' };

interface Renderer {
  render(spec: Spec): void;
  setDark?(dark: boolean): void;
}

const vscode = acquireVsCodeApi();
const config = JSON.parse(document.getElementById('preview-config')!.textContent!) as Config;
const app = document.getElementById('app')!;
const statusEl = document.getElementById('status')!;
const loadingEl = document.getElementById('loading')!;

// ---------------------------------------------------------------------------
// Theme
// ---------------------------------------------------------------------------
function isDark(): boolean {
  if (config.theme !== 'auto') return config.theme === 'dark';
  const cls = document.body.classList;
  return cls.contains('vscode-dark') || (cls.contains('vscode-high-contrast') && !cls.contains('vscode-high-contrast-light'));
}

function applyDocumentTheme(dark: boolean): void {
  const root = document.documentElement;
  // Swagger UI uses `html.dark-mode`, Redoc uses `html.dark` / `html.light`, our CSS uses data-theme.
  root.classList.toggle('dark-mode', dark);
  root.classList.toggle('dark', dark);
  root.classList.toggle('light', !dark);
  root.dataset.theme = dark ? 'dark' : 'light';
  try {
    localStorage.setItem('redoc.colorMode', dark ? 'dark' : 'light');
  } catch {
    /* storage may be unavailable */
  }
}

// ---------------------------------------------------------------------------
// Renderers
// ---------------------------------------------------------------------------
declare const Scalar: {
  createApiReference(el: HTMLElement | string, cfg: Record<string, unknown>): {
    updateConfiguration?(cfg: Record<string, unknown>): void;
    destroy?(): void;
  };
};
declare const SwaggerUIBundle: ((cfg: Record<string, unknown>) => { specActions: { updateSpec(s: string): void } }) & {
  presets: { apis: unknown };
};
declare const Redoc: { init(spec: Spec, options: Record<string, unknown>, el: HTMLElement): unknown };

function scalarRenderer(): Renderer {
  let instance: ReturnType<typeof Scalar.createApiReference> | undefined;
  let lastSpec: Spec | undefined;
  const base = (): Record<string, unknown> => ({
    // Privacy: no telemetry, no hosted fonts, no proxy, no AI agent / MCP / cloud features.
    telemetry: false,
    withDefaultFonts: false,
    proxyUrl: undefined,
    agent: { disabled: true },
    mcp: { disabled: true },
    showDeveloperTools: 'never',
    showToolbar: 'never',
    documentDownloadType: 'none',
    hideClientButton: !config.tryItOut,
    hideTestRequestButton: !config.tryItOut,
    persistAuth: false,
    // Integration
    layout: config.scalarLayout,
    darkMode: isDark(),
    forceDarkModeState: isDark() ? 'dark' : 'light',
    hideDarkModeToggle: true,
    customCss: `.scalar-app, .light-mode, .dark-mode { --scalar-font: var(--vscode-font-family, system-ui, -apple-system, 'Segoe UI', sans-serif); --scalar-font-code: var(--vscode-editor-font-family, ui-monospace, monospace); }`,
  });
  return {
    render(spec) {
      lastSpec = spec;
      const cfg = { ...base(), content: spec };
      if (instance?.updateConfiguration) {
        instance.updateConfiguration(cfg);
      } else {
        instance?.destroy?.();
        app.replaceChildren();
        instance = Scalar.createApiReference(app, cfg);
      }
    },
    setDark() {
      if (lastSpec) this.render(lastSpec);
    },
  };
}

function swaggerUiRenderer(): Renderer {
  let ui: ReturnType<typeof SwaggerUIBundle> | undefined;
  return {
    render(spec) {
      if (ui) {
        ui.specActions.updateSpec(JSON.stringify(spec));
        return;
      }
      ui = SwaggerUIBundle({
        domNode: app,
        spec,
        presets: [SwaggerUIBundle.presets.apis],
        layout: 'BaseLayout',
        // Privacy: never send the spec to validator.swagger.io.
        validatorUrl: null,
        // No requests unless the user opted in (CSP still restricts targets).
        supportedSubmitMethods: config.tryItOut ? ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] : [],
        tryItOutEnabled: false,
        deepLinking: false,
        queryConfigEnabled: false,
        persistAuthorization: false,
        withCredentials: false,
        displayRequestDuration: true,
        filter: true,
        syntaxHighlight: { activated: true, theme: 'agate' },
      });
    },
  };
}

function redocRenderer(): Renderer {
  return {
    render(spec) {
      Redoc.init(
        spec,
        {
          // Privacy: Redoc 3 ships with OpenTelemetry tracing; turn it off.
          disableTelemetry: true,
          typeOfUsage: 'vs-code',
          sanitize: true,
          hideDownloadButtons: true,
          router: 'hash',
          hideLoading: true,
        },
        app,
      );
    },
  };
}

function createRenderer(id: RendererId): Renderer {
  switch (id) {
    case 'swagger-ui':
      return swaggerUiRenderer();
    case 'redoc':
      return redocRenderer();
    default:
      return scalarRenderer();
  }
}

// ---------------------------------------------------------------------------
// Status banner (parse errors keep the last good render visible)
// ---------------------------------------------------------------------------
function showStatus(message: string | undefined): void {
  if (!message) {
    statusEl.hidden = true;
    statusEl.textContent = '';
    return;
  }
  statusEl.hidden = false;
  statusEl.textContent = message;
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
let renderer: Renderer | undefined;
let hasRendered = false;
let dark = isDark();
applyDocumentTheme(dark);

new MutationObserver(() => {
  const next = isDark();
  if (next === dark) return;
  dark = next;
  applyDocumentTheme(dark);
  renderer?.setDark?.(dark);
}).observe(document.body, { attributes: true, attributeFilter: ['class'] });

function scrollContainer(): Element {
  return document.scrollingElement ?? document.documentElement;
}

/** Lets the extension (and its integration tests) know the renderer actually drew something. */
let reportTimer: ReturnType<typeof setTimeout> | undefined;
function reportRendered(version: number): void {
  clearTimeout(reportTimer);
  const started = Date.now();
  const tick = () => {
    // textContent, not innerText: Redoc uses `content-visibility: auto`, so text that hasn't
    // been painted yet (e.g. in a background window) is in the DOM but has no innerText.
    const textLength = app.textContent?.length ?? 0;
    // Some renderers (Redoc) render asynchronously; wait for content for up to 10s.
    if (textLength === 0 && statusEl.hidden && Date.now() - started < 10000) {
      reportTimer = setTimeout(tick, 250);
      return;
    }
    vscode.postMessage({
      type: 'rendered',
      version,
      renderer: config.renderer,
      textLength,
      error: statusEl.hidden ? undefined : statusEl.textContent,
    });
  };
  reportTimer = setTimeout(tick, 500);
}

// Surface renderer crashes instead of leaving a blank panel.
window.addEventListener('error', (e) => showStatus(`Renderer error: ${e.message}`));
window.addEventListener('unhandledrejection', (e) => {
  const reason = (e as PromiseRejectionEvent).reason;
  showStatus(`Renderer error: ${reason instanceof Error ? reason.message : String(reason)}`);
});

window.addEventListener('message', (event: MessageEvent<InboundMessage>) => {
  const msg = event.data;
  switch (msg.type) {
    case 'update': {
      const scroll = scrollContainer().scrollTop;
      try {
        renderer ??= createRenderer(config.renderer);
        renderer.render(msg.spec);
        showStatus(undefined);
      } catch (err) {
        showStatus(`Renderer error: ${err instanceof Error ? err.message : String(err)}`);
      }
      loadingEl.remove();
      reportRendered(msg.version);
      if (hasRendered) {
        requestAnimationFrame(() => (scrollContainer().scrollTop = scroll));
      }
      hasRendered = true;
      break;
    }
    case 'error':
      loadingEl.remove();
      showStatus(msg.message);
      break;
    case 'clearError':
      showStatus(undefined);
      break;
  }
});

// ---------------------------------------------------------------------------
// Preview -> source. Each renderer marks sections differently; collect raw markers from the
// clicked element up to the root and let the extension map them onto the spec.
// ---------------------------------------------------------------------------
const METHOD_CLASS = /\bopblock-(get|put|post|delete|options|head|patch|trace|query)\b/;

function anchorsFor(start: Element | null): string[] {
  const anchors: string[] = [];
  for (let el = start; el && el !== document.body; el = el.parentElement) {
    // Scalar: <section id="api-1/tag/pet/GET/pet/{petId}">, sidebar data-sidebar-id, disclosures.
    for (const raw of [el.id, el.getAttribute('data-sidebar-id')]) {
      if (!raw) continue;
      const scalar = /^api-\d+\/(.+)$/.exec(raw);
      if (scalar) anchors.push(`scalar:${scalar[1]}`);
      const disclosure = /^~disclosure\/([^/]+)\//.exec(raw);
      if (disclosure) {
        const id = /^api-\d+\/(.+)$/.exec(safeDecode(disclosure[1]));
        if (id) anchors.push(`scalar:${id[1]}`);
      }
      // Swagger UI: #model-Pet, #operations-tag-pet
      const model = /^model-(.+)$/.exec(raw);
      if (model) anchors.push(`schema:${model[1]}`);
      const tag = /^operations-tag-(.+)$/.exec(raw);
      if (tag) anchors.push(`tag:${safeDecode(tag[1])}`);
    }
    // Swagger UI operation block: method in the class, path in [data-path].
    const method = METHOD_CLASS.exec(el.className && typeof el.className === 'string' ? el.className : '');
    if (method && el.classList.contains('opblock')) {
      const route = el.querySelector('[data-path]')?.getAttribute('data-path');
      if (route) anchors.push(`op:${method[1]} ${route}`);
    }
    // Swagger UI model names, Redoc sections.
    const dataName = el.classList.contains('model-box') ? el.getAttribute('data-name') : null;
    if (dataName) anchors.push(`schema:${dataName}`);
    const section = el.getAttribute('data-section-id');
    if (section) anchors.push(`redoc:${section}`);
  }
  // Fall back to the current route (Redoc 3 shows one page per route; Scalar uses hashes too).
  const hash = safeDecode(location.hash.replace(/^#/, ''));
  if (hash) anchors.push(config.renderer === 'redoc' ? `redoc:${hash}` : `scalar:${hash}`);
  return [...new Set(anchors)];
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

if (config.doubleClickToSource) {
  document.addEventListener('dblclick', (event) => {
    const target = event.target as Element | null;
    // Leave double-click alone in inputs and code samples, where it selects text.
    if (target?.closest('input, textarea, select, [contenteditable], pre, code')) return;
    const anchors = anchorsFor(target);
    if (anchors.length === 0) return;
    window.getSelection()?.removeAllRanges();
    vscode.postMessage({ type: 'goToSource', anchors });
  });
}
// Remember what was right-clicked for the "Go to Source" context menu item.
document.addEventListener('contextmenu', (event) => vscode.postMessage({ type: 'context', anchors: anchorsFor(event.target as Element | null) }), true);

// Persist enough state for VS Code to restore the panel after a reload.
vscode.setState({ documentUri: config.documentUri, renderer: config.renderer });

// Block navigation away from the preview (links in descriptions open externally via VS Code).
document.addEventListener(
  'click',
  (event) => {
    const anchor = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!anchor) return;
    const href = anchor.getAttribute('href') ?? '';
    if (href.startsWith('#') || href === '') return;
    if (/^(https?|mailto):/i.test(href)) {
      event.preventDefault();
      vscode.postMessage({ type: 'openLink', href });
    }
  },
  true,
);

vscode.postMessage({ type: 'ready' });
