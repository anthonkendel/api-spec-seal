// Build script: bundles the extension host code, the webview script, and copies
// the renderer bundles (with their licenses) into dist/vendor so everything is
// served locally from the extension. No CDN is ever used.
import { cpSync, mkdirSync, rmSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const production = args.has('--production');
const watch = args.has('--watch');
const tests = args.has('--tests');

const vendor = [
  ['@scalar/api-reference/dist/browser/standalone.js', 'scalar/standalone.js'],
  ['swagger-ui-dist/swagger-ui-bundle.js', 'swagger-ui/swagger-ui-bundle.js'],
  ['swagger-ui-dist/swagger-ui-bundle.js.LICENSE.txt', 'swagger-ui/swagger-ui-bundle.js.LICENSE.txt'],
  ['swagger-ui-dist/swagger-ui.css', 'swagger-ui/swagger-ui.css'],
  ['swagger-ui-dist/LICENSE', 'swagger-ui/LICENSE'],
  ['swagger-ui-dist/NOTICE', 'swagger-ui/NOTICE'],
  ['redoc/bundles/redoc.standalone.js', 'redoc/redoc.standalone.js'],
  ['redoc/LICENSE', 'redoc/LICENSE'],
];

function copyVendor() {
  for (const [from, to] of vendor) {
    const src = join(root, 'node_modules', from);
    if (!existsSync(src)) {
      if (/LICENSE|NOTICE/.test(from)) { console.warn(`warn: missing ${from}`); continue; }
      throw new Error(`Missing vendor file: ${from}. Run npm install.`);
    }
    const dest = join(root, 'dist', 'vendor', to);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest);
  }
  // Redoc 3's standalone bundle is an ES module exporting { init }; expose it like Scalar/Swagger UI.
  writeFileSync(join(root, 'dist', 'vendor', 'redoc', 'redoc-global.js'), "import * as Redoc from './redoc.standalone.js';\nwindow.Redoc = Redoc;\n");
}

const common = { bundle: true, minify: production, sourcemap: !production, logLevel: 'info', legalComments: 'linked' };

if (tests) {
  rmSync(join(root, 'dist-test'), { recursive: true, force: true });
  const entryPoints = readdirSync(join(root, 'test')).filter((f) => f.endsWith('.test.ts')).map((f) => join(root, 'test', f));
  await esbuild.build({ ...common, entryPoints, outdir: join(root, 'dist-test'), platform: 'node', format: 'cjs', target: 'node20', outExtension: { '.js': '.cjs' } });
} else {
  if (!watch) rmSync(join(root, 'dist'), { recursive: true, force: true });
  copyVendor();
  const builds = [
    { ...common, entryPoints: [join(root, 'src/extension.ts')], outfile: join(root, 'dist/extension.js'), platform: 'node', format: 'cjs', target: 'node20', external: ['vscode'] },
    { ...common, entryPoints: [join(root, 'src/webview/main.ts')], outfile: join(root, 'dist/webview.js'), platform: 'browser', format: 'iife', target: 'es2022' },
  ];
  if (watch) {
    for (const b of builds) await (await esbuild.context(b)).watch();
  } else {
    await Promise.all(builds.map((b) => esbuild.build(b)));
  }
}
