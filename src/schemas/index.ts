/**
 * Validators for the official OpenAPI / Swagger JSON schemas.
 *
 * `scripts/build.mjs` compiles the schemas with Ajv at build time ("standalone" code) into
 * the `*.generated.cjs` files next to this one (not committed). Nothing is compiled when
 * the extension runs: no startup cost, and no code generated at runtime (`new Function`).
 */
import type { ValidateFunction } from 'ajv';

/** Swagger 2.0, OpenAPI 3.0 and OpenAPI 3.1. */
export type SchemaVersion = 'v2' | 'v30' | 'v31';

export function schemaValidator(version: SchemaVersion): ValidateFunction {
  // Plain requires so esbuild bundles all three; each is only evaluated when first used.
  switch (version) {
    case 'v2':
      return require('./v2.generated.cjs');
    case 'v30':
      return require('./v30.generated.cjs');
    case 'v31':
      return require('./v31.generated.cjs');
  }
}
