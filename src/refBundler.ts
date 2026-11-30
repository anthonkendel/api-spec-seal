/**
 * Inlines local file `$ref`s into one self-contained document, so the renderers in the
 * webview never need file access.
 *
 * This is the only code that reads files a spec points to, and it only does so through
 * `options.readFile` after `options.deny` allowed the path. Remote refs are never fetched.
 * Like specLoader, it has no `vscode` dependency so it can be unit-tested.
 *
 * Each external target is inlined once, at the first place it is used; later refs to it (or
 * into it) become internal refs to that place. Shared definitions (`components`,
 * `definitions`) are visited first, so that is usually where they end up.
 */
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'yaml';
import { escapePointer, isObj, resolvePointer, splitRef, type Obj } from './sourceIndex';

export interface BundleOptions {
  /** Absolute path of the root document; relative refs resolve against it. */
  rootPath: string;
  /** Returns why `fsPath` must not be read, or undefined when it may be. */
  deny(fsPath: string): string | undefined;
  readFile(fsPath: string): Promise<string>;
}

export interface BundleIssue {
  message: string;
  severity: 'error' | 'warning';
  /** Pointer (in the root document) of the `$ref` object that led to the problem. */
  at: string;
}

export interface BundleResult {
  spec: Obj;
  /** Absolute paths of every file the spec pulls in. */
  dependencies: string[];
  issues: BundleIssue[];
}

const MAX_FILES = 200;
const MAX_DEPTH = 100;
const SHARED_FIRST = ['components', 'definitions'];

export async function bundleRefs(root: Obj, options: BundleOptions): Promise<BundleResult> {
  const out = structuredClone(root);
  const files = new Map<string, Promise<unknown>>();
  /** `file#pointer` of every inlined target -> where it now lives in `out`. */
  const inlined = new Map<string, { file: string; pointer: string; at: string }>();
  const issues: BundleIssue[] = [];
  const seen = new WeakSet<object>();
  const rootPath = path.resolve(options.rootPath);

  const load = (fsPath: string): Promise<unknown> => {
    let file = files.get(fsPath);
    if (!file) {
      file = options.readFile(fsPath).then((text) => {
        const doc = parseDocument(text, { prettyErrors: false });
        if (doc.errors.length > 0) throw new Error(`${path.basename(fsPath)}: ${doc.errors[0].message.split('\n')[0]}`);
        // maxAliasCount guards against "billion laughs" style alias expansion.
        return doc.toJS({ maxAliasCount: 100 });
      });
      files.set(fsPath, file);
    }
    return file;
  };

  /** Where an already inlined target (or a part of it) lives in `out`. */
  const lookup = (file: string, pointer: string): string | undefined => {
    for (const entry of inlined.values()) {
      if (!samePath(entry.file, file)) continue;
      if (pointer === entry.pointer || pointer.startsWith(`${entry.pointer}/`)) return entry.at + pointer.slice(entry.pointer.length);
    }
    return undefined;
  };

  /**
   * Visits `holder[key]`, which came from `file`, lives at `at` in `out`, and was reached
   * through the root-document `$ref` at `entry` (or is part of the root document).
   */
  const visit = async (holder: Obj | unknown[], key: string | number, file: string, at: string, entry: string | undefined, depth: number): Promise<void> => {
    const node = (holder as Record<string | number, unknown>)[key];
    if (typeof node !== 'object' || node === null || seen.has(node)) return;
    seen.add(node);

    if (isObj(node) && typeof node.$ref === 'string') {
      const replacement = await resolve(node, node.$ref, file, at, entry ?? at, depth);
      if (replacement) {
        (holder as Record<string | number, unknown>)[key] = replacement.value;
        await visit(holder, key, replacement.file, at, entry ?? at, depth + 1);
      }
      return;
    }

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) await visit(node, i, file, `${at}/${i}`, entry, depth);
      return;
    }
    const keys = Object.keys(node);
    if (at === '') keys.sort((a, b) => Number(SHARED_FIRST.includes(b)) - Number(SHARED_FIRST.includes(a)));
    for (const k of keys) await visit(node as Obj, k, file, `${at}/${escapePointer(k)}`, entry, depth);
  };

  /** Handles one `$ref`. Returns the content to inline, or undefined when the ref stays a ref. */
  const resolve = async (node: Obj, ref: string, file: string, at: string, entry: string, depth: number): Promise<{ value: unknown; file: string } | undefined> => {
    const issue = (message: string, severity: BundleIssue['severity'] = 'warning') => {
      issues.push({ message, severity, at: entry });
      return undefined;
    };
    const { file: refFile, pointer, remote } = splitRef(ref);
    if (remote) return issue(`Remote $ref blocked (network access is disabled): ${ref}`);
    // A plain "#/..." in the root document is already self-contained.
    if (!refFile && samePath(file, rootPath)) return undefined;

    const target = refFile ? toFsPath(refFile, file) : file;
    if (samePath(target, rootPath)) {
      node.$ref = `#${pointer}`;
      return undefined;
    }
    const existing = lookup(target, pointer);
    if (existing !== undefined) {
      node.$ref = `#${existing}`;
      return undefined;
    }

    const denied = options.deny(target);
    if (denied) return issue(denied);
    if (depth > MAX_DEPTH || (files.size >= MAX_FILES && !files.has(target))) return issue(`$ref nesting is too deep or spans too many files: ${ref}`);

    let content: unknown;
    try {
      content = await load(target);
    } catch (err) {
      const reason = (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'file not found' : err instanceof Error ? err.message : String(err);
      return issue(`Could not read $ref ${ref}: ${reason}`, 'error');
    }
    const value = resolvePointer(content, pointer);
    if (value === undefined) return issue(`Unresolved $ref: ${ref} (no "${pointer || '/'}" in ${path.basename(target)})`, 'error');

    inlined.set(`${target}#${pointer}`, { file: target, pointer, at });
    const copy = structuredClone(value);
    // OpenAPI 3.1 allows `summary`/`description` next to `$ref`; they override the target's.
    const siblings = Object.entries(node).filter(([k]) => k !== '$ref');
    if (isObj(copy)) for (const [k, v] of siblings) copy[k] = v;
    return { value: copy, file: target };
  };

  await visit({ root: out }, 'root', rootPath, '', undefined, 0);
  return { spec: out, dependencies: [...files.keys()], issues };
}

function toFsPath(ref: string, from: string): string {
  if (/^file:/i.test(ref)) return path.normalize(fileURLToPath(ref));
  return path.resolve(path.dirname(from), decodeURIComponent(ref));
}

export function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
