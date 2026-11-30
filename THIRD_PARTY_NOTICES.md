# Third-party notices

ApiSpecSeal is MIT licensed (see `LICENSE`). It bundles third-party open-source code.

**The full license text of every bundled package is in `dist/THIRD_PARTY_LICENSES.txt`.**
The build generates that file from what esbuild actually bundled, so it always matches
the shipped code.

## Renderers

Shipped unmodified under `dist/vendor/`, with their own license files next to them.

| Package | License | Copyright |
|---|---|---|
| [@scalar/api-reference](https://github.com/scalar/scalar) | MIT | Scalar |
| [swagger-ui-dist](https://github.com/swagger-api/swagger-ui) | Apache-2.0 | SmartBear Software Inc. (see `dist/vendor/swagger-ui/NOTICE`) |
| [redoc](https://github.com/Redocly/redoc) | MIT | Rebilly, Inc. |

Each renderer is a prebuilt bundle that includes its own dependencies; their notices are
kept in the bundles (for Swagger UI also in `dist/vendor/swagger-ui/swagger-ui-bundle.js.LICENSE.txt`).

## Extension host

Parsing: [yaml](https://github.com/eemeli/yaml) (ISC). Validation:
[ajv](https://github.com/ajv-validator/ajv) and its dependencies (MIT, and BSD-3-Clause for
`fast-uri`), [ajv-draft-04](https://github.com/ajv-validator/ajv-draft-04) and the official
OpenAPI schemas from [@apidevtools/openapi-schemas](https://github.com/APIDevTools/openapi-schemas)
(MIT). The exact list and versions are in `dist/THIRD_PARTY_LICENSES.txt`.

## Examples

The specs in `examples/` were written for this project and are covered by its MIT license.
