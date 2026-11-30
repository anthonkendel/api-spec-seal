# Changelog

## Unreleased

- Renamed to **ApiSpecSeal**, with a new icon: an incognito seal balancing a `{ }` API spec. Settings and commands moved from `openapiPreview.*` to `apiSpecSeal.*`, and commands, views and Problems entries are labelled ApiSpecSeal.
- **Preview → source**: double-click (or right-click › Go to Source) an operation, schema or tag in Scalar, Swagger UI or Redoc to jump to its definition, following multi-file `$ref`s.
- **OpenAPI outline view** in the Explorer, with colour-coded methods and cursor following.
- **`$ref` go to definition, peek and hover**, across files.
- Hover and go-to-definition apply the same file policy as the preview (workspace-only, YAML/JSON only, nothing remote).
- CI on Linux, Windows and macOS against the oldest and newest supported VS Code; Dependabot.
- The package now includes the full license text of every bundled dependency (`dist/THIRD_PARTY_LICENSES.txt`), generated at build time.
- Example specs are now original (Seal Sanctuary API) instead of the Swagger Petstore.
- Validation calls Ajv with the official OpenAPI schemas directly instead of going through swagger-parser (3 fewer bundled packages). Errors inside shared definitions are reported once, where they are defined.
- Multi-file `$ref`s are resolved by ApiSpecSeal's own resolver instead of json-schema-ref-parser (2 fewer bundled packages, 7 in total instead of 12). Files reached through a `$ref` now get the same YAML alias limit as the spec itself, and `$ref` problems are reported at the `$ref` that caused them.

## 0.1.0

- Initial release: Scalar, Swagger UI and Redoc renderers, fully offline.
- Swagger 2.0, OpenAPI 3.0 / 3.1 / 3.2 in YAML and JSON, detected by content.
- Live preview, multi-file `$ref` resolution with file watching.
- Problems-panel diagnostics with exact source locations.
- Strict CSP, no telemetry, workspace-only `$ref`s, Restricted Mode support.
