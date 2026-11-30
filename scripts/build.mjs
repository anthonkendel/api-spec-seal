// Build script: bundles the extension host code, the webview script, and copies
// the renderer bundles (with their licenses) into dist/vendor so everything is
// served locally from the extension. No CDN is ever used.
import { cpSync, mkdirSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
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

/**
 * Writes dist/THIRD_PARTY_LICENSES.txt: the full license text of every npm package that
 * esbuild actually bundled (taken from the metafiles, so the list can't drift), plus
 * the vendored renderers.
 */
const MIT = (holder) => `MIT License

Copyright (c) ${holder}

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/** Packages whose npm tarball has no license file: the text of their upstream LICENSE. */
const MISSING_LICENSE_FILES = {
  '@scalar/api-reference': MIT('Scalar (https://github.com/scalar/scalar)'),
};

function writeLicenses(metafiles) {
  const packages = new Map();
  for (const meta of metafiles) {
    for (const input of Object.keys(meta.inputs)) {
      const m = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
      if (m) packages.set(m[1], join(root, 'node_modules', m[1]));
    }
  }
  for (const name of ['@scalar/api-reference', 'swagger-ui-dist', 'redoc']) packages.set(name, join(root, 'node_modules', name));
  const sections = [...packages].sort(([a], [b]) => a.localeCompare(b)).map(([name, dir]) => {
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.(md|txt))?$/i.test(f));
    const license = file ? readFileSync(join(dir, file), 'utf8').trim() : MISSING_LICENSE_FILES[name];
    if (!license) throw new Error(`No license file found for bundled package ${name}; add it to MISSING_LICENSE_FILES.`);
    const notice = readdirSync(dir).find((f) => /^notice(\.(md|txt))?$/i.test(f));
    const text = license + (notice ? `\n\n${readFileSync(join(dir, notice), 'utf8').trim()}` : '');
    return `${'-'.repeat(78)}\n${name}@${pkg.version} (${pkg.license})\n${'-'.repeat(78)}\n\n${text}\n`;
  });
  writeFileSync(
    join(root, 'dist', 'THIRD_PARTY_LICENSES.txt'),
    `ApiSpecSeal bundles the following third-party packages.\n\n${sections.join('\n')}`,
  );
  console.log(`  dist/THIRD_PARTY_LICENSES.txt (${packages.size} packages)`);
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
    const results = await Promise.all(builds.map((b) => esbuild.build({ ...b, metafile: true })));
    writeLicenses(results.map((r) => r.metafile));
  }
}
