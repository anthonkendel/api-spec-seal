# Security

ApiSpecSeal is designed to be safe for confidential API specifications.

## Threat model

The spec being previewed is treated as **untrusted input**: it may come from a cloned
repository or a third party.

### What we guarantee

1. **No data leaves your machine by default.**
   - The preview webview runs under a strict Content Security Policy:
     `default-src 'none'; connect-src 'none'; script-src 'nonce-…'`.
     The preview cannot make network requests (fetch, XHR, WebSocket, beacons), load remote
     scripts, styles or fonts, or embed frames.
   - Telemetry built into the renderers is disabled in configuration: Scalar's `telemetry`,
     AI agent and MCP features, and Redoc 3's OpenTelemetry tracing. The CSP blocks them even if
     that configuration were ignored.
   - Swagger UI's `validatorUrl` is set to `null`, so the spec is never sent to `validator.swagger.io`.
   - Validation runs in the extension host, locally.

2. **The extension reads only what it should.**
   - Remote `$ref`s (`http:`/`https:`) are never fetched.
   - Local `$ref`s are restricted to `.yaml`, `.yml` and `.json` files inside the open
     workspace folders, 10 MB max each. A spec can't pull `~/.ssh/id_rsa` or
     `/etc/passwd` into the preview.
   - Editor navigation (hover and go to definition on `$ref`, go to source from the preview)
     follows the same rule. Hovering a hostile `$ref` never loads the file: opening a document
     in VS Code notifies every installed extension, so that alone would leak it.
   - The webview's `localResourceRoots` contains only the extension's own `dist/` and
     `media/` folders, so the preview can't load workspace files directly.

3. **Spec content can't execute code.**
   - The spec reaches the webview through `postMessage` and is never interpolated into HTML.
   - Only `<script>` tags with a per-render random nonce run, and only bundled
     renderer files carry one. `unsafe-eval` is not allowed.
   - Markdown in descriptions is sanitized by the renderers (Redoc: `sanitize: true`;
     Swagger UI and Scalar use DOMPurify).
   - Links in descriptions open through VS Code's external-link confirmation, never inside the webview.
   - Messages from the webview are validated: "go to source" accepts at most 50 short strings,
     which are only matched against the spec's own paths, operations, schemas and tags.
   - Hovers render spec content as plain text and code blocks only (no HTML, no command links).

4. **Restricted Mode.** In untrusted workspaces, "Try it out" and external `$ref`
   resolution are always disabled, whatever the settings say.

### Opt-in features that relax this

| Setting | Effect |
|---|---|
| `apiSpecSeal.tryItOut.enabled` | Lets the preview send requests, but only to `tryItOut.allowedOrigins` (enforced by the CSP). |
| `apiSpecSeal.allowRemoteImages` | Allows `https:` images, which reveals your IP address to the image host. |
| `apiSpecSeal.refs.allowOutsideWorkspace` | Allows local `$ref`s outside the workspace. |

### Known residual risks

- `style-src 'unsafe-inline'` is required by all three renderers, which inject styles at
  runtime. CSS injection is limited because images, fonts and connections are restricted.
- Bundled renderers are third-party code. Versions are pinned exactly in `package.json`
  and `package-lock.json`, and every upgrade follows the checklist below.

## Upgrading bundled renderers

Dependabot opens one pull request per renderer (`@scalar/api-reference`, `swagger-ui-dist`,
`redoc`). CI proves the renderer still draws; it can't prove the renderer still respects
privacy. Before merging, a maintainer:

1. Reads the release notes between the two versions for new telemetry, analytics, AI, sharing,
   "send to cloud", font/CDN loading or auto-update features, and new configuration options
   that switch them off.
2. Adds any new opt-out to the renderer's config in `src/webview/main.ts`.
3. Runs the preview with **Developer: Open Webview Developer Tools** and confirms the Network
   tab shows no successful external request (CSP-blocked attempts are fine but should be
   switched off where possible).
4. Updates `THIRD_PARTY_NOTICES.md` if the license changed.

## Verifying the "no network" claim

Run the extension with DevTools open (**Developer: Open Webview Developer Tools**)
and check the Network tab. Every attempted external request appears as blocked by CSP.

## Reporting a vulnerability

Please report security issues privately through the repository's [security advisory feature](https://github.com/anthonkendel/api-spec-seal/security/advisories/new)
instead of opening a public issue.
