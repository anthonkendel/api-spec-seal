# ApiSpecSeal

**Your API specs stay sealed.** A **private, fully offline** preview for OpenAPI and Swagger specifications in VS Code.
Switch between three renderers: **Scalar**, **Swagger UI** and **Redoc**.

Built for teams with sensitive API definitions: no telemetry, no CDN, and no network
access unless you explicitly allow it.

## Features

- **Three renderers, one keystroke apart**: Scalar (default), Swagger UI and Redoc, all bundled inside the extension.
- **Every OpenAPI flavour**: Swagger 2.0, OpenAPI 3.0, 3.1 and 3.2, in `.yaml`, `.yml` or `.json`. Files are detected by content, so any filename works.
- **Live preview** as you type, without saving. Scroll position is kept between updates.
- **Multi-file specs**: local `$ref`s (`./schemas/book.yaml#/Book`) are resolved and watched, so editing a referenced file refreshes the preview.
- **Problems panel integration**: YAML syntax errors, JSON-schema validation errors and semantic checks (duplicate `operationId`, undeclared path parameters, broken `$ref`s), each pointing at the exact line.
- **Preview → source**: double-click an operation, schema or tag in the preview (or right-click › **Go to Source**) to jump to it in the editor. In multi-file specs it lands in the file that defines it. Works in all three renderers.
- **Outline** in the Explorer (the **ApiSpecSeal** view): info, servers, tags, paths with colour-coded methods, webhooks and components. Click to jump. The selection follows your cursor.
- **`$ref` navigation**: Ctrl+click (Cmd+click) or F12 on any `$ref` to go to its definition, including in other files. Hover a `$ref` to see the target inline.
- **Follows your theme**: light, dark and high-contrast.
- **Status bar**: spec version, operation count and problem count for the active file.
- **Remembers your renderer** per file, and restores open previews after a reload.

## Keyboard shortcuts

| Action | Windows / Linux | macOS | When |
|---|---|---|---|
| Open preview to the side | `Ctrl+K V` | `Cmd+K V` | in an OpenAPI file |
| Open preview in place | `Ctrl+Shift+V` | `Cmd+Shift+V` | in an OpenAPI file |
| Switch renderer | `Ctrl+K R` | `Cmd+K R` | in an OpenAPI file or preview |
| Back to source | `Ctrl+Shift+V` | `Cmd+Shift+V` | in the preview |
| Refresh preview | `Ctrl+R` | `Cmd+R` | in the preview |
| Go to source of a section | double-click | double-click | in the preview |
| Go to `$ref` definition | `F12` / `Ctrl+click` | `F12` / `Cmd+click` | on a `$ref` |
| Peek `$ref` definition | `Alt+F12` | `Option+F12` | on a `$ref` |

The shortcuts only apply to OpenAPI files, so they don't conflict with the Markdown preview.
Rebind them under **Preferences → Keyboard Shortcuts → "ApiSpecSeal"**.

All commands are in the Command Palette under **ApiSpecSeal:** (searching "OpenAPI" finds them too), in the editor title bar, in
the editor's right-click menu and in the Explorer's right-click menu.

## Privacy & security

| Concern | What this extension does |
|---|---|
| Telemetry | None. Scalar's and Redoc's built-in telemetry is turned off, and the CSP would block it anyway. |
| CDNs and fonts | All renderer code, styles and fonts ship inside the extension. Scalar's hosted fonts are disabled. |
| Network from the preview | Blocked by the webview Content Security Policy (`connect-src 'none'`). |
| Spec sent to validators | Never. Swagger UI's `validator.swagger.io` badge is disabled, and validation runs locally. |
| "Try it out" requests | Off by default. When enabled, requests can only reach the origins you list. |
| Remote `$ref`s (`https://…`) | Never fetched. Reported as a warning instead. |
| Local `$ref`s | Only `.yaml`/`.yml`/`.json` files inside your workspace folders, max 10 MB each. Hover and go-to-definition follow the same rule, so hovering a hostile `$ref: ~/.ssh/id_rsa` reads nothing. |
| Tracking pixels / remote images | Blocked by default (`apiSpecSeal.allowRemoteImages`). |
| Malicious HTML in descriptions | Sanitized by each renderer. Only nonce-tagged scripts shipped with the extension can run. |
| YAML "billion laughs" | Alias expansion is capped. |
| Untrusted workspaces | Restricted Mode always disables "Try it out" and external `$ref` resolution. |

See [`SECURITY.md`](https://github.com/anthonkendel/api-spec-seal/blob/main/SECURITY.md) (also shipped with the extension) for the full threat model and how to report issues.

## Settings

| Setting | Default | Description |
|---|---|---|
| `apiSpecSeal.defaultRenderer` | `scalar` | `scalar`, `swagger-ui` or `redoc` |
| `apiSpecSeal.theme` | `auto` | `auto` follows VS Code, or force `light` / `dark` |
| `apiSpecSeal.livePreview` | `true` | Update while typing (otherwise on save) |
| `apiSpecSeal.updateDelay` | `300` | Debounce in ms |
| `apiSpecSeal.validation.enabled` | `true` | Report problems in the Problems panel |
| `apiSpecSeal.tryItOut.enabled` | `false` | Allow real HTTP requests from the preview |
| `apiSpecSeal.tryItOut.allowedOrigins` | `["http://localhost:*", "http://127.0.0.1:*"]` | Origins that requests may reach |
| `apiSpecSeal.refs.resolveExternal` | `true` | Resolve local multi-file `$ref`s |
| `apiSpecSeal.refs.allowOutsideWorkspace` | `false` | Allow `$ref`s to files outside the workspace |
| `apiSpecSeal.allowRemoteImages` | `false` | Load `https://` images in descriptions and logos |
| `apiSpecSeal.scalar.layout` | `modern` | Scalar layout: `modern` or `classic` |
| `apiSpecSeal.preview.doubleClickToShowSource` | `true` | Double-click in the preview jumps to the source |

## Try it

The `examples/` folder has specs to experiment with:

- `seal-sanctuary-openapi-3.0.yaml`: a seal rescue sanctuary API in OpenAPI 3.0 (YAML), with tags, shared parameters and responses, and OAuth2/API key security
- `seal-sanctuary-swagger-2.0.json`: a smaller version in Swagger 2.0 (JSON)
- `multi-file/openapi.yaml`: OpenAPI 3.1 with `$ref`s across files, plus webhooks. Try Ctrl+click on a `$ref`, or double-click a schema in the preview.
- `openapi-3.2.yaml`: OpenAPI 3.2 features (`QUERY` method, nested tags)
- `invalid-spec.yaml`: intentionally broken, to show the Problems panel
- `security-demo.yaml`: shows remote, outside-workspace and non-spec `$ref`s being blocked

## Known limitations

- **OpenAPI 3.2** renders (best in Scalar), but schema validation is skipped until the validator supports 3.2.
- **Swagger UI and Redoc** don't follow the VS Code theme colours exactly. They switch between their own light and dark styles.
- **Redoc** shows its sidebar logo only when it can load it from Redocly's CDN. That request is blocked, so the logo stays hidden.
- External `$ref`s are only resolved for files on disk (not virtual file systems).

## Development

```bash
npm install
npm run build       # bundle extension + webview, copy renderer assets into dist/
npm test            # unit tests (parser, validation, ref security, CSP)
npm run typecheck
npm run package     # produce a .vsix
npm run test:integration   # runs the tests inside a real VS Code window
```

Press `F5` in VS Code to launch an Extension Development Host.

`test:integration` uses your installed VS Code, or downloads one when `CI` is set
(`VSCODE_VERSION=1.100.0` tests the oldest supported release). On Ubuntu 23.10+ a downloaded
build needs either `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0` or
`VSCODE_NO_SANDBOX=1`.

CI (`.github/workflows/ci.yml`) runs unit tests on Linux, Windows and macOS; integration tests
on the oldest and newest VS Code; and builds the `.vsix`. Dependabot proposes dependency
updates weekly. Renderer upgrades follow the privacy checklist in `SECURITY.md`.

## Contributing

[Issues](https://github.com/anthonkendel/api-spec-seal/issues) and pull requests are welcome. See [`CONTRIBUTING.md`](https://github.com/anthonkendel/api-spec-seal/blob/main/CONTRIBUTING.md) and the [Code of Conduct](https://github.com/anthonkendel/api-spec-seal/blob/main/CODE_OF_CONDUCT.md).
Please never paste a confidential spec into an issue.

## License

MIT © Anthon Holmquist and contributors. Bundled renderers keep their own licenses (Scalar: MIT,
Redoc: MIT, Swagger UI: Apache-2.0); see `THIRD_PARTY_NOTICES.md`. The full text of every
bundled license ships in `dist/THIRD_PARTY_LICENSES.txt`.
