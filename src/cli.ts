#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileAll, compileAllFile, compileServerFile, compileTestFile, compileWeb, compileWebProject, VERSION, type CompileAll } from './compiler.ts';
import { serverPackageManifest } from './codegen_server.ts';
import { CompileError, formatDiagnostics } from './diagnostics.ts';
import { generateWasmLoader } from './wasm_loader.ts';
import { buildWeb, findEntry, formatEntryErrors, type WebBackend } from './webbuild.ts';
import { startDevServer } from './devserver.ts';
import { bloodSpawn, childEnv, findBlood } from './toolchain.ts';
import { formatSource } from './formatter.ts';
import { lintSource } from './linter.ts';
import { collectDocs, renderMarkdown } from './docgen.ts';
import { createProject, type ScaffoldTemplate } from './scaffold.ts';
import { findManifest, initManifest, readManifest, writeManifest } from './pkg.ts';
import { runLsp } from './lsp.ts';
import { runRepl } from './repl.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..');

const HELP = `BloodScript ${VERSION} — a JavaScript-inspired language built on Blood

Usage:
  bloodscript run <file.bs> [-- args...]      Compile and run a script (Blood native backend)
  bloodscript build <file.bs> [options]       Build with a chosen backend:
      -o <out>                                Output path
      --target js                             Emit an ES module (.mjs) for Node; web mode enabled
      --target wasm32-unknown                 Build WebAssembly; functions without stdio effects
                                              and with number/float/boolean signatures are exported
                                              to JavaScript, and a <name>.mjs loader is written
      --target wasm32-wasi                    Build a WASI WebAssembly module
      --target server                         Compile a server-mode script (routes, templates, req/res)
                                              into a native HTTP server executable
      (default)                               Build a native executable with Blood
  bloodscript serve <file.bloodscript> [--port 8080]
                                              Build a server-mode script and run it (PORT env overrides the
                                              port in listen(); --port sets PORT for the server process)
  bloodscript emit <file.bs> [--target js]    Print the generated Blood source (or the JS module)
  bloodscript check <file.bs>                 Parse and type-check only

Web development:
  bloodscript dev [dir] [--port 4321] [--entry app.bloodscript] [--backend js|wasm]
                                              Serve a web project (index.html + style.css + app.bloodscript)
                                              with compile-on-request, live reload and the dom.* API.
                                              --backend js (default): compile the entry to app.js (JS backend)
                                              --backend wasm: compile via Blood to app.wasm + JS glue
  bloodscript web build [dir] [-o dist] [--entry app.bloodscript] [--backend js|wasm]
                                              Build a static site: HTML/CSS/assets + app.js (or app.wasm + app.js)

Tooling:
  bloodscript fmt [paths...] [--check|--stdout] Format .bs/.bloodscript files in place (4-space style)
  bloodscript lint [paths...]                 Report unused variables/imports and unreachable code
  bloodscript test [paths...] [--backend blood|js] [--filter text]
                                              Run *.test.bs / *.test.bloodscript files (test/assert/assertEq)
  bloodscript doc <paths...> [-o out.md]      Generate Markdown API docs from /// or /** */ doc comments
  bloodscript new <dir> [--template script|web|server|package]
                                              Scaffold a new project
  bloodscript pkg init|add <name> <path>|remove <name>|list
                                              Manage local path packages in bloodscript.json
  bloodscript repl                            Interactive REPL (persistent declarations and values)
  bloodscript lsp                             Language server over stdio (diagnostics, formatting, symbols, completion)

  bloodscript version                         Print the version
  bloodscript help                            Show this help

Environment:
  BLOODSCRIPT_BLOOD  Path to blood.exe (default: $BLOOD, bundled toolchain, or "blood" on PATH)
  BLOOD_CC           Path to clang.exe used by Blood
`;

export function fail(message: string): never {
  process.stderr.write(`bloodscript: ${message}\n`);
  process.exit(1);
}

function readSource(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    fail(`cannot read '${file}': ${(err as Error).message}`);
  }
}

function handleCompileError(file: string, err: unknown): never {
  if (err instanceof CompileError) {
    process.stderr.write(formatDiagnostics(file, err.diagnostics) + '\n');
    process.exit(1);
  }
  throw err;
}

/** Strict compile (Blood backend / WASM), resolving imports between files. */
function compileFile(file: string): CompileAll {
  try {
    return compileAllFile(file);
  } catch (err) {
    handleCompileError(file, err);
  }
}

/** Web-mode compile to JavaScript (top-level globals visible in functions, dom.* enabled). */
function compileJsFile(file: string, alwaysRunMain: boolean): string {
  const src = readSource(file);
  try {
    return compileWeb(src, { alwaysRunMain }).js;
  } catch (err) {
    handleCompileError(file, err);
  }
}

function runBlood(args: string[], cwd: string, inherit: boolean): number {
  const blood = findBlood();
  const res = spawnSync(blood, args, {
    cwd,
    env: childEnv(),
    stdio: inherit ? 'inherit' : 'pipe',
    encoding: 'utf8',
  });
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') fail(`cannot find the Blood compiler (${blood}); run scripts\\env.ps1 or set BLOODSCRIPT_BLOOD`);
    fail(`failed to start Blood: ${res.error.message}`);
  }
  if (!inherit) {
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
  }
  return res.status ?? 1;
}

/** Resolves/fetches Blood package dependencies (sql, sql.sqlite) for generated DB servers; quiet on success. */
function lockPackages(dir: string): number {
  const res = bloodSpawn(['pkg', 'lock'], dir);
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') fail('cannot find the Blood compiler; run scripts\\env.ps1 or set BLOODSCRIPT_BLOOD');
    fail(`failed to start Blood: ${res.error.message}`);
  }
  if (res.status !== 0) {
    // The network may be unavailable; Blood's package cache can usually satisfy the same lock offline.
    const offline = bloodSpawn(['pkg', 'lock', '--offline'], dir);
    if (!offline.error && offline.status === 0) return 0;
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
  }
  return res.status ?? 1;
}

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
}

function packageBlood(ffiSymbols: string[] | null): string {
  let out = 'Package {\n    name: "bs_app"\n    src: "."\n    entry: "bs_script.main"\n';
  if (ffiSymbols) out += `    ffi: Ffi { symbols: [${ffiSymbols.map((s) => JSON.stringify(s)).join(', ')}] }\n`;
  out += '}\n';
  return out;
}

function cmdRun(args: string[]): number {
  const file = args[0];
  if (!file) fail('run needs a file: bloodscript run <file.bs> [-- args...]');
  let scriptArgs: string[] = [];
  const sep = args.indexOf('--');
  if (sep >= 0) scriptArgs = args.slice(sep + 1);
  const bloodSource = compileFile(file).blood;
  return withTempDir('bloodscript-run-', (dir) => {
    const gen = path.join(dir, 'main.blood');
    fs.writeFileSync(gen, bloodSource, 'utf8');
    const bloodArgs = ['run', gen];
    if (scriptArgs.length > 0) bloodArgs.push('--', ...scriptArgs);
    return runBlood(bloodArgs, process.cwd(), true);
  });
}

function targetKind(target: string | undefined): 'native' | 'js' | 'server' | 'wasm-unknown' | 'wasm-other' {
  if (!target) return 'native';
  if (target === 'js' || target === 'javascript' || target === 'esm') return 'js';
  if (target === 'server') return 'server';
  if (target === 'wasm32-unknown' || target === 'wasm32-unknown-unknown' || target === 'wasm32' || target === 'wasm') return 'wasm-unknown';
  if (target.startsWith('wasm') || target === 'wasi' || target === 'wasip1') return 'wasm-other';
  return 'native';
}

function cmdBuild(args: string[]): number {
  const file = args[0];
  if (!file) fail('build needs a file: bloodscript build <file.bs> [-o out] [--target js|wasm32-unknown|...]');
  let out: string | undefined;
  let target: string | undefined;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === '-o' || a === '--out') {
      out = args[++i];
      if (!out) fail('-o needs a path');
    } else if (a.startsWith('-o=')) {
      out = a.slice(3);
    } else if (a === '--target') {
      target = args[++i];
      if (!target) fail('--target needs a value');
    } else if (a.startsWith('--target=')) {
      target = a.slice('--target='.length);
    } else {
      fail(`unknown build option '${a}'`);
    }
  }

  const kind = targetKind(target);
  const base = path.basename(file).replace(/\.(bs|bloodscript)$/i, '');

  if (kind === 'js') {
    const outPath = path.resolve(process.cwd(), out ?? `${base}.mjs`);
    const outDir = path.dirname(outPath);
    let project: ReturnType<typeof compileWebProject>;
    try {
      // Imported modules are written next to the output file, mirroring their paths from the entry's directory.
      project = compileWebProject(file, { alwaysRunMain: false, rootDir: path.dirname(path.resolve(file)), entryOut: path.basename(outPath) });
    } catch (err) {
      handleCompileError(file, err);
    }
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(outPath, project.entryJs, 'utf8');
    for (const mod of project.modules) {
      const modPath = path.join(outDir, mod.rel);
      fs.mkdirSync(path.dirname(modPath), { recursive: true });
      fs.writeFileSync(modPath, mod.js, 'utf8');
    }
    process.stdout.write(`ok: built ${file} -> ${outPath} (JavaScript module${project.modules.length > 0 ? ` + ${project.modules.length} imported module${project.modules.length === 1 ? '' : 's'}` : ''})\n`);
    return 0;
  }

  if (kind === 'server') {
    let compiled: ReturnType<typeof compileServerFile>;
    try {
      compiled = compileServerFile(file);
    } catch (err) {
      handleCompileError(file, err);
    }
    const outPath = out ?? (process.platform === 'win32' ? `${base}.exe` : base);
    const outAbs = path.resolve(process.cwd(), outPath);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    return withTempDir('bloodscript-build-', (dir) => {
      fs.writeFileSync(path.join(dir, 'package.blood'), serverPackageManifest(compiled.usesDb), 'utf8');
      fs.writeFileSync(path.join(dir, 'main.blood'), compiled.blood, 'utf8');
      if (compiled.usesDb) {
        const lock = lockPackages(dir);
        if (lock !== 0) return lock;
      }
      return runBlood(['build', 'bs_script.main', '-o', outAbs], dir, false);
    });
  }

  const all = compileFile(file);

  if (kind === 'wasm-unknown') {
    const outAbs = path.resolve(process.cwd(), out ?? `${base}.wasm`);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    const useExports = all.exports.length > 0;
    return withTempDir('bloodscript-build-', (dir) => {
      fs.writeFileSync(path.join(dir, 'package.blood'), packageBlood(useExports ? ['bs_*'] : null), 'utf8');
      fs.writeFileSync(path.join(dir, 'main.blood'), useExports ? all.wasmBlood : all.blood, 'utf8');
      const bloodArgs = ['build', 'bs_script.main', '--target', 'wasm32-unknown-unknown', '-o', outAbs];
      if (useExports) bloodArgs.push('--emit', 'cdylib');
      const code = runBlood(bloodArgs, dir, false);
      if (code !== 0) return code;
      if (useExports) {
        const loaderPath = outAbs.replace(/\.wasm$/i, '') + '.mjs';
        fs.writeFileSync(loaderPath, generateWasmLoader(path.basename(outAbs), all.exports), 'utf8');
        const names = all.exports.map((e) => e.name).join(', ');
        process.stdout.write(`ok: wrote ${loaderPath} (WebAssembly loader exporting: ${names})\n`);
      }
      return 0;
    });
  }

  if (kind === 'wasm-other') {
    const outAbs = path.resolve(process.cwd(), out ?? `${base}.wasm`);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    return withTempDir('bloodscript-build-', (dir) => {
      fs.writeFileSync(path.join(dir, 'package.blood'), packageBlood(null), 'utf8');
      fs.writeFileSync(path.join(dir, 'main.blood'), all.blood, 'utf8');
      return runBlood(['build', 'bs_script.main', '--target', target as string, '-o', outAbs], dir, false);
    });
  }

  // Native executable through Blood.
  const outPath = out ?? (process.platform === 'win32' ? `${base}.exe` : base);
  const outAbs = path.resolve(process.cwd(), outPath);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  return withTempDir('bloodscript-build-', (dir) => {
    fs.writeFileSync(path.join(dir, 'package.blood'), packageBlood(null), 'utf8');
    fs.writeFileSync(path.join(dir, 'main.blood'), all.blood, 'utf8');
    const bloodArgs = ['build', 'bs_script.main', '-o', outAbs];
    if (target) bloodArgs.push('--target', target);
    return runBlood(bloodArgs, dir, false);
  });
}

function cmdEmit(args: string[]): number {
  const file = args[0];
  if (!file) fail('emit needs a file: bloodscript emit <file.bs> [--target js]');
  const wantJs = args.includes('--target') ? args[args.indexOf('--target') + 1] === 'js' : args.includes('--js') || args.includes('--target=js');
  if (wantJs) {
    process.stdout.write(compileJsFile(file, false));
    return 0;
  }
  process.stdout.write(compileFile(file).blood);
  return 0;
}

function cmdServe(args: string[]): number {
  const file = args[0];
  if (!file) fail('serve needs a file: bloodscript serve <file.bloodscript> [--port 8080]');
  let port: string | undefined;
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === '--port' || a === '-p') {
      port = args[++i];
      if (!port || !/^\d+$/.test(port) || Number(port) > 65535) fail(`invalid port '${port ?? ''}'`);
    } else if (a.startsWith('--port=')) {
      port = a.slice('--port='.length);
      if (!/^\d+$/.test(port) || Number(port) > 65535) fail(`invalid port in '${a}'`);
    } else {
      fail(`unknown serve option '${a}'`);
    }
  }
  let compiled: ReturnType<typeof compileServerFile>;
  try {
    compiled = compileServerFile(file);
  } catch (err) {
    handleCompileError(file, err);
  }
  const exeName = process.platform === 'win32' ? 'server.exe' : 'server';
  return withTempDir('bloodscript-serve-', (dir) => {
    fs.writeFileSync(path.join(dir, 'package.blood'), serverPackageManifest(compiled.usesDb), 'utf8');
    fs.writeFileSync(path.join(dir, 'main.blood'), compiled.blood, 'utf8');
    if (compiled.usesDb) {
      const lock = lockPackages(dir);
      if (lock !== 0) return lock;
    }
    const outAbs = path.join(dir, exeName);
    const build = bloodSpawn(['build', 'bs_script.main', '-o', outAbs], dir);
    if (build.error) {
      if (build.error.code === 'ENOENT') fail('cannot find the Blood compiler; run scripts\\env.ps1 or set BLOODSCRIPT_BLOOD');
      fail(`failed to start Blood: ${build.error.message}`);
    }
    if (build.status !== 0) {
      if (build.stdout) process.stdout.write(build.stdout);
      if (build.stderr) process.stderr.write(build.stderr);
      return build.status;
    }
    const env = childEnv();
    if (port !== undefined) env.PORT = port;
    process.stdout.write(`BloodScript server for ${file}${port ? ` (PORT=${port})` : ''} — press Ctrl+C to stop\n`);
    const run = spawnSync(outAbs, [], { cwd: process.cwd(), env, stdio: 'inherit' });
    if (run.error) fail(`failed to start server: ${run.error.message}`);
    return run.status ?? 1;
  });
}

function cmdCheck(args: string[]): number {
  const file = args[0];
  if (!file) fail('check needs a file: bloodscript check <file.bs>');
  compileFile(file);
  process.stdout.write(`ok: ${file}\n`);
  return 0;
}

function parseBackend(value: string | undefined): WebBackend {
  if (value === undefined || value === 'js') return 'js';
  if (value === 'wasm') return 'wasm';
  fail(`unknown backend '${value}' (expected js or wasm)`);
}

async function cmdDev(args: string[]): Promise<number> {
  let dir = '.';
  let port = 4321;
  let entry: string | undefined;
  let host: string | undefined;
  let backend: WebBackend = 'js';
  let dirSet = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--port' || a === '-p') {
      const v = args[++i];
      port = Number(v);
      if (!v || !Number.isInteger(port) || port < 0 || port > 65535) fail(`invalid port '${v ?? ''}'`);
    } else if (a.startsWith('--port=')) {
      port = Number(a.slice('--port='.length));
      if (!Number.isInteger(port) || port < 0 || port > 65535) fail(`invalid port in '${a}'`);
    } else if (a === '--entry') {
      entry = args[++i];
      if (!entry) fail('--entry needs a file');
    } else if (a === '--host') {
      host = args[++i];
    } else if (a === '--backend') {
      backend = parseBackend(args[++i]);
    } else if (a.startsWith('--backend=')) {
      backend = parseBackend(a.slice('--backend='.length));
    } else if (a.startsWith('-')) {
      fail(`unknown dev option '${a}'`);
    } else if (!dirSet) {
      dir = a;
      dirSet = true;
    } else {
      fail(`unexpected argument '${a}'`);
    }
  }
  let server;
  try {
    server = await startDevServer({ root: dir, entry, port, host, backend });
  } catch (err) {
    fail((err as Error).message);
  }
  const shownHost = host ?? '127.0.0.1';
  process.stdout.write(`BloodScript dev server (${backend} backend) running at http://${shownHost}:${server.port}/\n`);
  process.stdout.write(`  root:  ${server.root}\n  entry: ${path.relative(server.root, server.entryPath) || server.entryPath}\n`);
  process.stdout.write(`  ${backend === 'wasm' ? '/app.wasm is compiled through Blood on request' : '/app.js is compiled on every request'}; live reload is on. Press Ctrl+C to stop.\n`);
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      server.close().then(() => resolve());
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  return 0;
}

function cmdWeb(args: string[]): number {
  const sub = args[0];
  if (sub !== 'build') fail("usage: bloodscript web build [dir] [-o dist] [--entry app.bloodscript]");
  let dir = '.';
  let dirSet = false;
  let out: string | undefined;
  let entry: string | undefined;
  let backend: WebBackend = 'js';
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === '-o' || a === '--out') {
      out = args[++i];
      if (!out) fail('-o needs a path');
    } else if (a.startsWith('-o=')) {
      out = a.slice(3);
    } else if (a === '--entry') {
      entry = args[++i];
      if (!entry) fail('--entry needs a file');
    } else if (a === '--backend') {
      backend = parseBackend(args[++i]);
    } else if (a.startsWith('--backend=')) {
      backend = parseBackend(a.slice('--backend='.length));
    } else if (a.startsWith('-')) {
      fail(`unknown web build option '${a}'`);
    } else if (!dirSet) {
      dir = a;
      dirSet = true;
    } else {
      fail(`unexpected argument '${a}'`);
    }
  }
  const root = path.resolve(dir);
  const outDir = path.resolve(out ?? path.join(root, 'dist'));
  try {
    const result = buildWeb({ root, outDir, entry, backend });
    process.stdout.write(`ok: built ${root} -> ${result.outDir} (${backend} backend)\n`);
    for (const f of result.files) process.stdout.write(`  ${f}\n`);
    return 0;
  } catch (err) {
    if (err instanceof CompileError) {
      // Report diagnostics against the entry file name.
      let entryName = entry ?? 'app.bloodscript';
      try {
        entryName = path.relative(root, findEntry(root, entry));
      } catch {
        // keep fallback name
      }
      process.stderr.write(formatEntryErrors(entryName, err.diagnostics) + '\n');
      return 1;
    }
    fail((err as Error).message);
  }
}

// ---------------------------------------------------------------- tooling commands (Phase 14)

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'toolchain', 'vendor', 'build', '.bloodscript-cache']);

function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/');
}

function displayPath(abs: string): string {
  const rel = path.relative(process.cwd(), abs);
  return rel === '' ? '.' : toPosixPath(rel);
}

function isSourceFile(name: string): boolean {
  return /\.(bs|bloodscript)$/i.test(name);
}

function isTestFile(name: string): boolean {
  return /\.test\.(bs|bloodscript)$/i.test(name);
}

/** Recursively collects BloodScript files from paths; explicit files are always included. */
function collectFiles(inputs: string[], dirPredicate: (name: string) => boolean): string[] {
  const out: string[] = [];
  const walk = (p: string): void => {
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      const entries = fs.readdirSync(p, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) {
        if (ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
        walk(path.join(p, ent.name));
      }
    } else if (st.isFile() && dirPredicate(path.basename(p))) {
      out.push(path.resolve(p));
    }
  };
  for (const inp of inputs) {
    const abs = path.resolve(inp);
    if (!fs.existsSync(abs)) fail(`path not found: '${inp}'`);
    if (fs.statSync(abs).isFile()) out.push(abs);
    else walk(abs);
  }
  return [...new Set(out)].sort();
}

function cmdFmt(args: string[]): number {
  let check = false;
  let toStdout = false;
  const inputs: string[] = [];
  for (const a of args) {
    if (a === '--check') check = true;
    else if (a === '--stdout') toStdout = true;
    else if (a === '--write') {
      // default
    } else if (a.startsWith('-')) fail(`unknown fmt option '${a}'`);
    else inputs.push(a);
  }
  if (inputs.length === 0) inputs.push('.');
  const files = collectFiles(inputs, isSourceFile);
  if (files.length === 0) fail('no BloodScript files found');
  if (toStdout) {
    if (files.length !== 1) fail('--stdout needs a single file');
    const src = readSource(files[0]);
    try {
      process.stdout.write(formatSource(src));
    } catch (err) {
      handleCompileError(displayPath(files[0]), err);
    }
    return 0;
  }
  let changed = 0;
  for (const file of files) {
    const src = readSource(file);
    let out: string;
    try {
      out = formatSource(src);
    } catch (err) {
      handleCompileError(displayPath(file), err);
    }
    if (out === src) continue;
    changed++;
    if (check) {
      process.stdout.write(`would reformat ${displayPath(file)}\n`);
    } else {
      fs.writeFileSync(file, out, 'utf8');
      process.stdout.write(`formatted ${displayPath(file)}\n`);
    }
  }
  if (check) {
    if (changed > 0) {
      process.stdout.write(`fmt: ${changed} file(s) would be reformatted\n`);
      return 1;
    }
    process.stdout.write(`fmt: all ${files.length} file(s) formatted\n`);
    return 0;
  }
  process.stdout.write(`fmt: ${changed} formatted, ${files.length - changed} unchanged\n`);
  return 0;
}

function cmdLint(args: string[]): number {
  const inputs: string[] = [];
  for (const a of args) {
    if (a.startsWith('-')) fail(`unknown lint option '${a}'`);
    inputs.push(a);
  }
  if (inputs.length === 0) inputs.push('.');
  const files = collectFiles(inputs, isSourceFile);
  if (files.length === 0) fail('no BloodScript files found');
  let warnings = 0;
  let parseErrors = 0;
  const warnedFiles = new Set<string>();
  for (const file of files) {
    const rel = displayPath(file);
    const src = readSource(file);
    let diags;
    try {
      diags = lintSource(src);
    } catch (err) {
      if (err instanceof CompileError) {
        process.stderr.write(formatDiagnostics(rel, err.diagnostics) + '\n');
        parseErrors++;
        continue;
      }
      throw err;
    }
    for (const d of diags) {
      process.stdout.write(`${rel}:${d.line}:${d.col}: ${d.severity}: ${d.message} [${d.rule}]\n`);
      warnings++;
      warnedFiles.add(rel);
    }
  }
  if (parseErrors > 0) return 1;
  if (warnings === 0) {
    process.stdout.write(`lint: ${files.length} file(s) clean\n`);
    return 0;
  }
  process.stdout.write(`lint: ${warnings} problem(s) in ${warnedFiles.size} file(s)\n`);
  return 1;
}

function runTestFile(
  tmpRoot: string,
  index: number,
  rel: string,
  compiled: { backend: 'blood' | 'js'; code: string; tests: number },
): { status: number; stdout: string; stderr: string; pass: number; fail: number } {
  let stdout = '';
  let stderr = '';
  let status = 1;
  if (compiled.backend === 'js') {
    const gen = path.join(tmpRoot, `t${index}.mjs`);
    fs.writeFileSync(gen, compiled.code, 'utf8');
    const res = spawnSync(process.execPath, [gen], { encoding: 'utf8', cwd: process.cwd() });
    stdout = res.stdout ?? '';
    stderr = res.stderr ?? '';
    status = res.status ?? 1;
  } else {
    const gen = path.join(tmpRoot, `t${index}.blood`);
    fs.writeFileSync(gen, compiled.code, 'utf8');
    const res = bloodSpawn(['run', gen], process.cwd());
    if (res.error) {
      if ((res.error as NodeJS.ErrnoException).code === 'ENOENT') {
        fail('cannot find the Blood compiler; run scripts\\env.ps1 or set BLOODSCRIPT_BLOOD');
      }
      throw new Error(`failed to start Blood: ${res.error.message}`);
    }
    stdout = res.stdout;
    stderr = res.stderr;
    status = res.status;
  }
  const lines = stdout.split(/\r?\n/);
  const pass = lines.filter((l) => l.startsWith('ok ')).length;
  const failCount = lines.filter((l) => l.startsWith('not ok ')).length;
  return { status, stdout, stderr, pass, fail: failCount };
}

function cmdTest(args: string[]): number {
  let backend: 'blood' | 'js' = 'blood';
  let filter = '';
  const inputs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--backend') {
      const v = args[++i];
      if (v !== 'blood' && v !== 'js') fail(`unknown test backend '${v ?? ''}' (expected blood or js)`);
      backend = v;
    } else if (a.startsWith('--backend=')) {
      const v = a.slice('--backend='.length);
      if (v !== 'blood' && v !== 'js') fail(`unknown test backend '${v}' (expected blood or js)`);
      backend = v;
    } else if (a === '--filter') {
      filter = args[++i] ?? '';
      if (filter === '') fail('--filter needs a value');
    } else if (a.startsWith('--filter=')) {
      filter = a.slice('--filter='.length);
    } else if (a.startsWith('-')) fail(`unknown test option '${a}'`);
    else inputs.push(a);
  }
  if (inputs.length === 0) inputs.push('.');
  const files = collectFiles(inputs, isTestFile);
  if (files.length === 0) fail('no test files found (expected *.test.bs or *.test.bloodscript)');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-test-'));
  let totalPass = 0;
  let totalFail = 0;
  let hadError = false;
  try {
    for (let idx = 0; idx < files.length; idx++) {
      const file = files[idx];
      const rel = displayPath(file);
      let compiled;
      try {
        compiled = compileTestFile(file, { backend, filter: filter.length > 0 ? filter : undefined });
      } catch (err) {
        if (err instanceof CompileError) {
          process.stderr.write(formatDiagnostics(rel, err.diagnostics) + '\n');
          return 1;
        }
        throw err;
      }
      process.stdout.write(`# ${rel}\n`);
      const r = runTestFile(tmpRoot, idx, rel, compiled);
      if (r.stdout !== '') process.stdout.write(r.stdout.endsWith('\n') ? r.stdout : r.stdout + '\n');
      if (r.stderr.trim() !== '') process.stderr.write(r.stderr.endsWith('\n') ? r.stderr : r.stderr + '\n');
      totalPass += r.pass;
      totalFail += r.fail;
      if (r.status !== 0 && r.fail === 0) hadError = true; // crash/compile diagnostic without test failures
    }
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
  const totalTests = totalPass + totalFail;
  process.stdout.write(`# total: ${files.length} file${files.length === 1 ? '' : 's'}, ${totalTests} test${totalTests === 1 ? '' : 's'}, ${totalPass} passed, ${totalFail} failed\n`);
  return totalFail > 0 || hadError ? 1 : 0;
}

function cmdDoc(args: string[]): number {
  let out: string | undefined;
  const inputs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-o' || a === '--out') {
      out = args[++i];
      if (!out) fail('-o needs a path');
    } else if (a.startsWith('-o=')) out = a.slice(3);
    else if (a.startsWith('-')) fail(`unknown doc option '${a}'`);
    else inputs.push(a);
  }
  if (inputs.length === 0) fail('doc needs one or more files or directories: bloodscript doc <paths...> [-o out.md]');
  const files = collectFiles(inputs, isSourceFile);
  if (files.length === 0) fail('no BloodScript files found');
  const sections: string[] = [];
  for (const file of files) {
    const rel = displayPath(file);
    const src = readSource(file);
    try {
      sections.push(renderMarkdown(rel, collectDocs(src)));
    } catch (err) {
      if (err instanceof CompileError) {
        process.stderr.write(formatDiagnostics(rel, err.diagnostics) + '\n');
        return 1;
      }
      throw err;
    }
  }
  const md = sections.join('\n---\n\n').replace(/\s*$/, '\n');
  if (out) {
    const abs = path.resolve(process.cwd(), out);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, md, 'utf8');
    process.stdout.write(`ok: wrote ${out} (${files.length} file${files.length === 1 ? '' : 's'})\n`);
    return 0;
  }
  process.stdout.write(md);
  return 0;
}

function cmdNew(args: string[]): number {
  let dirArg: string | undefined;
  let template: ScaffoldTemplate = 'script';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--template' || a === '-t') {
      const v = args[++i];
      if (v !== 'script' && v !== 'web' && v !== 'server' && v !== 'package') {
        fail(`unknown template '${v ?? ''}' (expected script, web, server or package)`);
      }
      template = v;
    } else if (a.startsWith('--template=')) {
      const v = a.slice('--template='.length);
      if (v !== 'script' && v !== 'web' && v !== 'server' && v !== 'package') {
        fail(`unknown template '${v}' (expected script, web, server or package)`);
      }
      template = v;
    } else if (a.startsWith('-')) fail(`unknown new option '${a}'`);
    else if (!dirArg) dirArg = a;
    else fail(`unexpected argument '${a}'`);
  }
  if (!dirArg) fail('new needs a directory: bloodscript new <dir> [--template script|web|server|package]');
  let res: ReturnType<typeof createProject>;
  try {
    res = createProject(dirArg, template);
  } catch (err) {
    fail((err as Error).message);
  }
  process.stdout.write(`ok: created ${res.name} (${res.template}) in ${dirArg}\n`);
  for (const f of res.files) process.stdout.write(`  ${f}\n`);
  process.stdout.write(`next: ${res.next}\n`);
  return 0;
}

function cmdPkg(args: string[]): number {
  const sub = args[0];
  const usage = 'pkg needs a subcommand: init [name] | add <name> <path> | remove <name> | list';
  const manifestInCwd = (): string => {
    const m = findManifest(process.cwd());
    if (!m) fail('no bloodscript.json found (run bloodscript pkg init)');
    return m;
  };
  if (sub === 'init') {
    let name = args[1];
    if (!name) name = path.basename(process.cwd()).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^[^a-z]+/, '') || 'app';
    if (!/^[a-z][a-z0-9_-]*$/.test(name)) fail(`invalid package name '${name}' (use lowercase letters, digits, - and _)`);
    try {
      initManifest(process.cwd(), name);
    } catch (err) {
      fail((err as Error).message);
    }
    process.stdout.write(`ok: wrote bloodscript.json (${name})\n`);
    return 0;
  }
  if (sub === 'add') {
    const name = args[1];
    const depArg = args[2];
    if (!name || !depArg) fail('usage: bloodscript pkg add <name> <path>');
    if (!/^[a-z][a-z0-9_-]*$/.test(name)) fail(`invalid package name '${name}' (use lowercase letters, digits, - and _)`);
    const manifestPath = manifestInCwd();
    let manifest;
    try {
      manifest = readManifest(manifestPath);
    } catch (err) {
      fail((err as Error).message);
    }
    const absDep = path.resolve(process.cwd(), depArg);
    if (!fs.existsSync(absDep)) fail(`path not found: '${depArg}'`);
    const rel = toPosixPath(path.relative(path.dirname(manifestPath), absDep)) || '.';
    manifest.deps = { ...(manifest.deps ?? {}), [name]: rel };
    try {
      writeManifest(manifestPath, manifest);
    } catch (err) {
      fail((err as Error).message);
    }
    process.stdout.write(`ok: added ${name} -> ${rel}\n`);
    return 0;
  }
  if (sub === 'remove') {
    const name = args[1];
    if (!name) fail('usage: bloodscript pkg remove <name>');
    const manifestPath = manifestInCwd();
    let manifest;
    try {
      manifest = readManifest(manifestPath);
    } catch (err) {
      fail((err as Error).message);
    }
    if (!manifest.deps || manifest.deps[name] === undefined) fail(`dependency '${name}' not found in bloodscript.json`);
    delete manifest.deps[name];
    writeManifest(manifestPath, manifest);
    process.stdout.write(`ok: removed ${name}\n`);
    return 0;
  }
  if (sub === 'list') {
    const manifestPath = manifestInCwd();
    let manifest;
    try {
      manifest = readManifest(manifestPath);
    } catch (err) {
      fail((err as Error).message);
    }
    const entries = Object.entries(manifest.deps ?? {}).sort(([a], [b]) => a.localeCompare(b));
    if (entries.length === 0) process.stdout.write('no dependencies\n');
    else for (const [name, dep] of entries) process.stdout.write(`${name} -> ${dep}\n`);
    return 0;
  }
  fail(usage);
}

async function cmdRepl(): Promise<number> {
  return runRepl();
}

async function cmdLsp(): Promise<number> {
  const code = await runLsp();
  // Release stdio so the process can exit after the LSP `exit` notification.
  try {
    process.stdin.pause();
    (process.stdin as unknown as { unref?: () => void }).unref?.();
    process.stdin.destroy();
  } catch {
    // ignore
  }
  return code;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    process.stdout.write(HELP);
    return cmd ? 0 : 1;
  }
  if (cmd === 'version' || cmd === '--version' || cmd === '-V') {
    process.stdout.write(`bloodscript ${VERSION}\n`);
    return 0;
  }
  switch (cmd) {
    case 'run':
      return cmdRun(argv.slice(1));
    case 'build':
      return cmdBuild(argv.slice(1));
    case 'emit':
      return cmdEmit(argv.slice(1));
    case 'check':
      return cmdCheck(argv.slice(1));
    case 'dev':
      return cmdDev(argv.slice(1));
    case 'web':
      return cmdWeb(argv.slice(1));
    case 'serve':
      return cmdServe(argv.slice(1));
    case 'fmt':
      return cmdFmt(argv.slice(1));
    case 'lint':
      return cmdLint(argv.slice(1));
    case 'test':
      return cmdTest(argv.slice(1));
    case 'doc':
      return cmdDoc(argv.slice(1));
    case 'new':
      return cmdNew(argv.slice(1));
    case 'pkg':
      return cmdPkg(argv.slice(1));
    case 'repl':
      return cmdRepl();
    case 'lsp':
      return cmdLsp();
    default:
      fail(`unknown command '${cmd}' (try: bloodscript help)`);
  }
}

process.exitCode = await main();
