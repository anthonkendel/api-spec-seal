# Changelog

## 0.1.0 (2026-12-15)

First public preview. Expect rough edges, and please [report anything that breaks](https://github.com/anthonkendel/api-spec-seal/issues).

- **Offline preview** of OpenAPI and Swagger specs with Scalar (default), Swagger UI or Redoc, all bundled. No telemetry, no network access, strict Content Security Policy.
- Swagger 2.0 and OpenAPI 3.0, 3.1 and 3.2, in YAML and JSON, recognised by content. The preview updates live as you type.
- **Validation** against the official OpenAPI schemas, plus checks for duplicate operationIds, path parameters and unresolved `$ref`s, shown in the Problems panel at the exact source location. (3.2 is previewed but not yet schema-validated.)
- **Multi-file specs**: `$ref`s to other YAML/JSON files are resolved and watched. Only files inside the workspace are read; remote `$ref`s are never fetched.
- **Preview → source**: double-click (or right-click › Go to Source) an operation, schema or tag in the preview to jump to its definition, following multi-file `$ref`s.
- **OpenAPI outline view** in the Explorer, with colour-coded methods and cursor following.
- **`$ref` go to definition, peek and hover**, across files, with the same file rules as the preview.
- Restricted Mode support, and the full license text of every bundled dependency in `dist/THIRD_PARTY_LICENSES.txt`.
