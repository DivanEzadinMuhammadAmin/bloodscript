import fs from 'node:fs';
import path from 'node:path';
import { compileWebProject } from './compiler.ts';
import { CompileError, type Diagnostic } from './diagnostics.ts';
import { buildWebWasm, WASM_WEB_GLUE } from './webwasm.ts';

export type WebBackend = 'js' | 'wasm';

export const DEFAULT_ENTRY_CANDIDATES = [
  'app.bloodscript',
  'main.bloodscript',
  'index.bloodscript',
  'app.bs',
  'main.bs',
  'index.bs',
];

/** Finds the BloodScript entry file of a web project. */
export function findEntry(root: string, entry?: string): string {
  const dir = path.resolve(root);
  if (entry) {
    const p = path.resolve(dir, entry);
    if (!fs.existsSync(p)) throw new Error(`entry file not found: ${p}`);
    return p;
  }
  for (const c of DEFAULT_ENTRY_CANDIDATES) {
    const p = path.join(dir, c);
    if (fs.existsSync(p)) return p;
  }
  const found = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.bloodscript') || f.endsWith('.bs'))
    .sort();
  if (found.length === 1) return path.join(dir, found[0]);
  throw new Error(
    `no entry file found in ${dir} (looked for ${DEFAULT_ENTRY_CANDIDATES.join(', ')}; pass --entry <file>)`,
  );
}

export type CompiledEntry =
  | { ok: true; js: string; modules: { rel: string; js: string }[] }
  | { ok: false; diagnostics: Diagnostic[] };

export interface CompileEntryOptions {
  /** Project root for import output paths (defaults to the entry's directory). */
  rootDir?: string;
  /** Output file name of the entry relative to the root (default "app.js"). */
  entryOut?: string;
  alwaysRunMain?: boolean;
}

/** Compiles the web entry (and any modules it imports) for browsers. */
export function compileEntry(entryPath: string, options: CompileEntryOptions = {}): CompiledEntry {
  try {
    const proj = compileWebProject(entryPath, {
      alwaysRunMain: options.alwaysRunMain ?? true,
      rootDir: options.rootDir,
      entryOut: options.entryOut ?? 'app.js',
    });
    return { ok: true, js: proj.entryJs, modules: proj.modules };
  } catch (err) {
    if (err instanceof CompileError) return { ok: false, diagnostics: err.diagnostics };
    throw err;
  }
}

export function formatEntryErrors(entryPath: string, diagnostics: Diagnostic[]): string {
  const name = path.basename(entryPath);
  return diagnostics.map((d) => `${name}:${d.line}:${d.col}: error: ${d.message}`).join('\n');
}

export const SCRIPT_TAG = '<script type="module" src="/app.js"></script>';
export const LIVE_RELOAD_SNIPPET =
  '<script>(() => { try { const es = new EventSource("/__bloodscript/events"); es.onmessage = () => location.reload(); } catch (e) {} })();</script>';

/** Injects the compiled-module script tag (unless the page already references app.js) and optionally live reload. */
export function transformHtml(html: string, opts: { liveReload: boolean }): string {
  const hasAppScript = /<script[^>]+src\s*=\s*["'][^"']*app\.js/i.test(html);
  const inject: string[] = [];
  if (!hasAppScript) inject.push(SCRIPT_TAG);
  if (opts.liveReload) inject.push(LIVE_RELOAD_SNIPPET);
  if (inject.length === 0) return html;
  const payload = inject.join('\n');
  const lower = html.toLowerCase();
  const idx = lower.lastIndexOf('</body>');
  if (idx >= 0) return html.slice(0, idx) + payload + '\n' + html.slice(idx);
  return html + '\n' + payload + '\n';
}

export interface WebBuildOptions {
  root: string;
  outDir: string;
  entry?: string;
  /** 'js' (default): compile the entry to app.js; 'wasm': build app.wasm + JS glue (Blood backend). */
  backend?: WebBackend;
}

export interface WebBuildResult {
  outDir: string;
  files: string[];
}

/**
 * Builds a static website: copies HTML/CSS/assets, compiles the .bloodscript entry to app.js,
 * and ensures index.html loads it (no live-reload code in production output).
 */
export function buildWeb(options: WebBuildOptions): WebBuildResult {
  const root = path.resolve(options.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`web project folder not found: ${root}`);
  }
  const entryPath = findEntry(root, options.entry);
  const backend = options.backend ?? 'js';
  let appFiles: { name: string; data: Buffer | string }[];
  if (backend === 'wasm') {
    const built = buildWebWasm(entryPath);
    if (!built.ok) {
      if (built.kind === 'compile') throw new CompileError(built.diagnostics);
      throw new Error(built.message);
    }
    appFiles = [
      { name: 'app.js', data: WASM_WEB_GLUE },
      { name: 'app.wasm', data: built.wasm },
    ];
  } else {
    const compiled = compileEntry(entryPath, { rootDir: root, entryOut: 'app.js', alwaysRunMain: true });
    if (!compiled.ok) throw new CompileError(compiled.diagnostics);
    appFiles = [{ name: 'app.js', data: compiled.js }, ...compiled.modules.map((m) => ({ name: m.rel, data: m.js }))];
  }

  const outDir = path.resolve(options.outDir);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const files: string[] = [];

  const copyDir = (srcDir: string, rel: string): void => {
    for (const ent of fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(srcDir, ent.name);
      const relPath = rel ? path.join(rel, ent.name) : ent.name;
      if (full === outDir || full.startsWith(outDir + path.sep)) continue;
      if (ent.name.startsWith('.')) continue;
      if (ent.name === 'node_modules') continue;
      if (full === entryPath) continue;
      if (/\.(bloodscript|bs)$/i.test(ent.name)) continue; // sources are compiled, never shipped
      if (ent.isDirectory()) {
        fs.mkdirSync(path.join(outDir, relPath), { recursive: true });
        copyDir(full, relPath);
        continue;
      }
      if (rel === '' && ent.name === 'index.html') continue; // transformed below
      fs.mkdirSync(path.dirname(path.join(outDir, relPath)), { recursive: true });
      fs.copyFileSync(full, path.join(outDir, relPath));
      files.push(relPath);
    }
  };
  copyDir(root, '');

  for (const f of appFiles) {
    fs.mkdirSync(path.dirname(path.join(outDir, f.name)), { recursive: true });
    fs.writeFileSync(path.join(outDir, f.name), f.data);
    files.push(f.name);
  }

  const indexPath = path.join(root, 'index.html');
  if (fs.existsSync(indexPath)) {
    const html = fs.readFileSync(indexPath, 'utf8');
    fs.writeFileSync(path.join(outDir, 'index.html'), transformHtml(html, { liveReload: false }), 'utf8');
    files.push('index.html');
  }
  return { outDir, files: [...new Set(files)].sort() };
}
