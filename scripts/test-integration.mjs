// Runs test/integration inside VS Code with a throwaway profile.
// Uses $VSCODE_BIN, else the locally installed `code`. In CI (or when no local VS Code
// exists) it downloads $VSCODE_VERSION (default: stable) with @vscode/test-electron.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
execFileSync(process.execPath, [join(root, 'scripts/build.mjs')], { stdio: 'inherit' });
await esbuild.build({
  entryPoints: [join(root, 'test/integration/index.ts')], bundle: true, platform: 'node', format: 'cjs',
  outfile: join(root, 'dist-test/integration/index.cjs'), external: ['vscode'], logLevel: 'warning',
});
async function vscodeBinary() {
  if (process.env.VSCODE_BIN) return process.env.VSCODE_BIN;
  const local = process.platform === 'linux' ? '/usr/share/code/code' : undefined;
  if (!process.env.CI && local && existsSync(local)) return local;
  const { downloadAndUnzipVSCode } = await import('@vscode/test-electron');
  return downloadAndUnzipVSCode({ version: process.env.VSCODE_VERSION ?? 'stable', cachePath: join(root, '.vscode-test') });
}
const bin = await vscodeBinary();
console.log(`Using VS Code at ${bin}`);
const profile = mkdtempSync(join(tmpdir(), 'api-spec-seal-it-'));
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const res = spawnSync(bin, [
  join(root, 'examples'),
  `--extensionDevelopmentPath=${root}`,
  `--extensionTestsPath=${join(root, 'dist-test/integration/index.cjs')}`,
  `--user-data-dir=${join(profile, 'user')}`,
  `--extensions-dir=${join(profile, 'ext')}`,
  '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-gpu', '--new-window',
  // Opt-in for downloaded builds on Ubuntu 23.10+, where AppArmor blocks Chromium's sandbox
  // unless chrome-sandbox is setuid root. CI lifts the AppArmor restriction instead.
  ...(process.env.VSCODE_NO_SANDBOX === '1' ? ['--no-sandbox'] : []),
], { stdio: 'inherit', env });
rmSync(profile, { recursive: true, force: true });
process.exit(res.status ?? 1);
