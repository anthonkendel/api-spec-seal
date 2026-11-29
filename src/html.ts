/**
 * Builds the webview HTML and its Content Security Policy.
 *
 * Security model:
 *  - All renderer code is loaded from files shipped inside the extension (no CDN).
 *  - Only <script> tags carrying a per-render random nonce may execute.
 *  - `connect-src 'none'` by default: the preview cannot make any network request,
 *    so a spec (or a renderer's built-in telemetry) can never phone home.
 *  - The spec itself is delivered via postMessage, never interpolated into HTML.
 */
import { randomBytes } from 'node:crypto';

export type RendererId = 'scalar' | 'swagger-ui' | 'redoc';

export const RENDERERS: Record<RendererId, { label: string; description: string }> = {
  scalar: { label: 'Scalar', description: 'Modern three-column API reference' },
  'swagger-ui': { label: 'Swagger UI', description: 'Classic interactive explorer' },
  redoc: { label: 'Redoc', description: 'Clean three-panel documentation' },
};

export interface WebviewConfig {
  renderer: RendererId;
  theme: 'auto' | 'light' | 'dark';
  tryItOut: boolean;
  scalarLayout: 'modern' | 'classic';
  documentUri: string;
  doubleClickToSource: boolean;
}

export interface HtmlInputs {
  cspSource: string;
  /** Resolves a path relative to the extension's `dist/` folder into a webview URI. */
  asset(relativePath: string): string;
  config: WebviewConfig;
  allowRemoteImages: boolean;
  allowedOrigins: string[];
}

interface ScriptAsset {
  src: string;
  /** Redoc 3 ships as an ES module. */
  module?: boolean;
}

const RENDERER_ASSETS: Record<RendererId, { scripts: ScriptAsset[]; styles: string[] }> = {
  scalar: { scripts: [{ src: 'vendor/scalar/standalone.js' }], styles: [] },
  'swagger-ui': { scripts: [{ src: 'vendor/swagger-ui/swagger-ui-bundle.js' }], styles: ['vendor/swagger-ui/swagger-ui.css'] },
  // Tiny shim that imports the ES module and exposes it as `window.Redoc`.
  redoc: { scripts: [{ src: 'vendor/redoc/redoc-global.js', module: true }], styles: [] },
};

/** Accept only CSP host-source expressions such as `https://api.example.com` or `http://localhost:*`. */
const ORIGIN_PATTERN = /^(https?|wss?):\/\/(\*\.)?[a-zA-Z0-9.-]+(:(\d{1,5}|\*))?$/;

export function sanitizeOrigins(origins: unknown): string[] {
  if (!Array.isArray(origins)) return [];
  return origins.filter((o): o is string => typeof o === 'string' && ORIGIN_PATTERN.test(o.trim())).map((o) => o.trim());
}

export function buildCsp(inputs: Pick<HtmlInputs, 'cspSource' | 'allowRemoteImages' | 'allowedOrigins'> & { nonce: string; tryItOut: boolean }): string {
  const connect = inputs.tryItOut && inputs.allowedOrigins.length > 0 ? sanitizeOrigins(inputs.allowedOrigins).join(' ') : "'none'";
  return [
    "default-src 'none'",
    `script-src 'nonce-${inputs.nonce}'`,
    // Swagger UI, Redoc (styled-components) and Scalar (Vue) all inject inline styles.
    `style-src ${inputs.cspSource} 'unsafe-inline'`,
    `img-src ${inputs.cspSource} data: blob:${inputs.allowRemoteImages ? ' https:' : ''}`,
    `font-src ${inputs.cspSource} data:`,
    `connect-src ${connect}`,
    'worker-src blob:',
    "frame-src 'none'",
    "child-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; ');
}

export function buildHtml(inputs: HtmlInputs): string {
  const nonce = randomBytes(16).toString('base64');
  const csp = buildCsp({ ...inputs, nonce, tryItOut: inputs.config.tryItOut });
  const assets = RENDERER_ASSETS[inputs.config.renderer];
  const styles = ['preview.css', ...assets.styles].map((s) => `<link rel="stylesheet" href="${inputs.asset(s)}">`).join('\n    ');
  // Module scripts and `defer` classic scripts execute in document order after parsing,
  // so webview.js always runs after the renderer is defined.
  const scripts = [...assets.scripts, { src: 'webview.js' }]
    .map((s) => `<script nonce="${nonce}" ${s.module ? 'type="module"' : 'defer'} src="${inputs.asset(s.src)}"></script>`)
    .join('\n    ');
  // JSON inside a non-executable <script type="application/json">; escape '<' so it can't close the tag.
  const configJson = JSON.stringify(inputs.config).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="${csp}">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta name="referrer" content="no-referrer">
    <title>ApiSpecSeal Preview</title>
    ${styles}
  </head>
  <body data-renderer="${inputs.config.renderer}">
    <div id="status" role="status" aria-live="polite" hidden></div>
    <div id="loading" class="loading">Loading ${RENDERERS[inputs.config.renderer].label}…</div>
    <div id="app"></div>
    <script type="application/json" id="preview-config">${configJson}</script>
    ${scripts}
  </body>
</html>`;
}
