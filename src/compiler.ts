import fs from 'node:fs';
import path from 'node:path';
import { parse } from './parser.ts';
import { check, type CheckResult, type ImportResolution, type ImportedFunctionSig } from './checker.ts';
import { exportableFunctions, generate } from './codegen.ts';
import { generateJs } from './codegen_js.ts';
import { generateWasmWeb, type WasmWebOutput } from './codegen_wasm_web.ts';
import { generateServer, type ServerOutput } from './codegen_server.ts';
import { CompileError, type Diagnostic } from './diagnostics.ts';
import type { Type, Program, Expr } from './ast.ts';
import type { WasmExportInfo } from './wasm_loader.ts';
import { bundleProgram } from './bundler.ts';
import { lintSource } from './linter.ts';
import {
  compileBhtmlPage,
  decodePageLine,
  encodePagePosition,
  pageFnName,
  remapPagePosition,
  resolvePagePath,
  type BhtmlLineMap,
} from './bhtml.ts';

export const VERSION = '0.1.0';

export interface CompileAll {
  /** Runnable Blood source (no export wrappers). */
  blood: string;
  /** Blood source with @export wrappers for WebAssembly/JavaScript callers. */
  wasmBlood: string;
  /** ES module JavaScript (JavaScript backend). */
  js: string;
  /** Functions exported from the WebAssembly build. */
  exports: WasmExportInfo[];
}

function analyze(source: string): { program: ReturnType<typeof parse>; res: ReturnType<typeof check> } {
  const program = parse(source);
  const res = check(program);
  return { program, res };
}

/** Compiles BloodScript source text to Blood source text. Throws CompileError on any error. */
export function compile(source: string): string {
  const { res } = analyze(source);
  return generate(res);
}

/** Compiles to every backend: Blood (run + WASM exports) and JavaScript. */
export function compileAll(source: string): CompileAll {
  const { res } = analyze(source);
  return {
    blood: generate(res),
    wasmBlood: generate(res, { wasmExports: true }),
    js: generateJs(res),
    exports: exportableFunctions(res),
  };
}

/**
 * File-based strict compile: resolves `import { ... } from "./x.bs"` between files by bundling
 * every module into one Blood program (functions/globals from dependency modules are prefixed),
 * then runs the normal checker/codegen. Used by `bloodscript run/build/check/emit`.
 */
export function compileAllFile(entryPath: string): CompileAll {
  const program = bundleProgram(entryPath);
  const res = check(program);
  return {
    blood: generate(res),
    wasmBlood: generate(res, { wasmExports: true }),
    js: generateJs(res),
    exports: exportableFunctions(res),
  };
}

export interface WebCompileOptions {
  /** Run the program body as soon as the module is evaluated (browser apps). */
  alwaysRunMain?: boolean;
}

/**
 * Compiles BloodScript source text in web mode: top-level variables become module globals
 * visible in functions and the dom.* API is enabled. Output is an ES module (JavaScript backend).
 * Imports need a file path, so use compileWebProject for multi-file web modules.
 */
export function compileWeb(source: string, options: WebCompileOptions = {}): { js: string } {
  const program = parse(source);
  const res = check(program, { web: true });
  return { js: generateJs(res, { web: true, alwaysRunMain: options.alwaysRunMain === true }) };
}

export interface CompiledWebModule {
  /** Output path relative to the output root, using forward slashes (e.g. "lib/format.js"). */
  rel: string;
  js: string;
}

export interface CompiledWebProject {
  /** Entry JS file name relative to the output root (e.g. "app.js"). */
  entryRel: string;
  entryJs: string;
  /** Imported modules, compiled to their own ES modules next to the entry output. */
  modules: CompiledWebModule[];
}

export interface WebProjectOptions {
  alwaysRunMain?: boolean;
  /** Project root for module output paths; imports must stay inside it. Defaults to the entry file's directory. */
  rootDir?: string;
  /** Output file name of the entry relative to the root (default "app.js"). */
  entryOut?: string;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function jsPathFor(absPath: string): string {
  return toPosix(absPath).replace(/\.(bloodscript|bs)$/i, '.js');
}

/**
 * Compiles a web entry file and, recursively, every module it imports (ES modules for the
 * JavaScript backend). Import specifiers must end with `.bloodscript` or `.bs`; imported
 * modules are emitted at their project-relative path with a `.js` extension.
 */
export function compileWebProject(entryPath: string, options: WebProjectOptions = {}): CompiledWebProject {
  const entryAbs = path.resolve(entryPath);
  const rootAbs = path.resolve(options.rootDir ?? path.dirname(entryAbs));
  const entryOutRaw = options.entryOut ?? 'app.js';
  const entryOut = toPosix(entryOutRaw);
  const state: {
    cache: Map<string, { res: CheckResult; js: string }>;
    modules: Map<string, string>;
    stack: string[];
  } = { cache: new Map(), modules: new Map(), stack: [] };

  const relFromRoot = (abs: string): string | null => {
    const rel = toPosix(path.relative(rootAbs, abs));
    if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return rel;
  };

  const exportsOf = (res: CheckResult): { functions: Record<string, ImportedFunctionSig>; consts: Record<string, Type> } => {
    const functions: Record<string, ImportedFunctionSig> = {};
    for (const fn of res.fns) {
      functions[fn.name] = { params: fn.params.map((p) => p.type), returnType: fn.returnType, async: fn.async };
    }
    const consts: Record<string, Type> = {};
    for (const st of res.topStmts) {
      if (st.kind === 'let' && st.declKind === 'const' && st.decl) consts[st.decl.name] = st.decl.type;
    }
    return { functions, consts };
  };

  const compileModule = (abs: string, outRel: string, isEntry: boolean): { res: CheckResult; js: string } => {
    const source = fs.readFileSync(abs, 'utf8');
    const program = parse(source);
    state.stack.push(abs);
    let res: CheckResult;
    try {
      res = check(program, {
        web: true,
        resolveImport: (specifier: string): ImportResolution => resolveImport(abs, outRel, specifier),
      });
    } finally {
      state.stack.pop();
    }
    const js = generateJs(res, {
      web: true,
      // Imported modules always run their top-level code on first import (so exported consts exist).
      alwaysRunMain: isEntry ? options.alwaysRunMain === true : true,
    });
    const entry = { res, js };
    state.cache.set(abs, entry);
    if (!isEntry) state.modules.set(outRel, js);
    return entry;
  };

  const resolveImport = (fromAbs: string, fromOutRel: string, specifier: string): ImportResolution => {
    if (!/^\.\.?\//.test(specifier)) {
      return { ok: false, errors: [`import path '${specifier}' must be relative (start with ./ or ../) in web projects; package imports are only supported on native Blood builds (strict/server)`] };
    }
    if (!/\.(bloodscript|bs)$/i.test(specifier)) {
      return { ok: false, errors: [`import path '${specifier}' must end with .bloodscript or .bs`] };
    }
    const targetAbs = path.resolve(path.dirname(fromAbs), specifier);
    if (!fs.existsSync(targetAbs) || !fs.statSync(targetAbs).isFile()) {
      return { ok: false, errors: [`module not found: '${specifier}' (looked for ${targetAbs})`] };
    }
    const rel = relFromRoot(targetAbs);
    if (rel === null) {
      return { ok: false, errors: [`import '${specifier}' is outside the project root (${rootAbs})`] };
    }
    const cycleStart = state.stack.indexOf(targetAbs);
    if (cycleStart >= 0) {
      const names = [...state.stack.slice(cycleStart), targetAbs].map((p) => path.basename(p));
      return { ok: false, errors: [`import cycle: ${names.join(' -> ')}`] };
    }
    let target = state.cache.get(targetAbs);
    if (!target) {
      try {
        target = compileModule(targetAbs, jsPathFor(rel), false);
      } catch (err) {
        if (err instanceof CompileError) {
          const label = path.basename(targetAbs);
          return { ok: false, errors: err.diagnostics.map((d) => `${label}:${d.line}:${d.col}: ${d.message}`) };
        }
        throw err;
      }
    }
    const targetOutRel = jsPathFor(rel);
    let jsSpecifier = path.posix.relative(path.posix.dirname(fromOutRel), targetOutRel);
    if (!jsSpecifier.startsWith('.')) jsSpecifier = './' + jsSpecifier;
    return { ok: true, jsSpecifier, ...exportsOf(target.res) };
  };

  const compiled = compileModule(entryAbs, entryOut, true);
  state.modules.delete(entryOut);
  return {
    entryRel: entryOut,
    entryJs: compiled.js,
    modules: [...state.modules.entries()].map(([rel, js]) => ({ rel, js })),
  };
}

/**
 * Compiles BloodScript in web mode to Blood source for the WASM web backend
 * (WebAssembly module with DOM host imports; built by the Blood compiler).
 */
export function compileWebWasm(source: string): WasmWebOutput {
  const program = parse(source);
  const imp = program.body.find((s) => s.kind === 'import');
  if (imp) {
    throw new CompileError([
      {
        line: imp.line,
        col: imp.col,
        message: "imports are not supported by the WASM web backend yet; use --backend js (JavaScript backend) or keep the entry in a single file",
      },
    ]);
  }
  const res = check(program, { web: true });
  return generateWasmWeb(res);
}

// ---------------------------------------------------------------- .bhtml pages

export interface PageExpansionEntry {
  abs: string;
  rel: string;
  fnName: string;
  index: number;
  lineMap: BhtmlLineMap[];
}

interface PageEntry extends PageExpansionEntry {
  program: Program;
}

interface PageExpansion {
  pages: PageEntry[];
}

function walkAstObjects(value: unknown, visit: (obj: Record<string, unknown>) => void): void {
  if (value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) walkAstObjects(item, visit);
    return;
  }
  const obj = value as Record<string, unknown>;
  visit(obj);
  for (const key of Object.keys(obj)) {
    if (key === 'decl' || key === 'fn' || key === 'ty' || key === 'obj' || key === 'route' || key === 'tpl') continue;
    walkAstObjects(obj[key], visit);
  }
}

function encodePageAst(pageProgram: Program, lineMap: BhtmlLineMap[], pageIndex: number): void {
  walkAstObjects(pageProgram, (obj) => {
    if (typeof obj.line === 'number' && typeof obj.col === 'number') {
      const mapped = remapPagePosition(lineMap, obj.line, obj.col);
      const enc = encodePagePosition(mapped, pageIndex);
      obj.line = enc.line;
      obj.col = enc.col;
    }
    if (typeof obj.propLine === 'number' && typeof obj.propCol === 'number') {
      const mapped = remapPagePosition(lineMap, obj.propLine, obj.propCol);
      const enc = encodePagePosition(mapped, pageIndex);
      obj.propLine = enc.line;
      obj.propCol = enc.col;
    }
  });
}

const SERVER_BUILTIN_MARKERS = new Set([
  'route', 'static', 'listen', 'dbOpen', 'dbScript', 'dbExec', 'dbQuery', 'render', 'page',
  'csrfToken', 'csrfCheck', 'hashPassword', 'verifyPassword',
  'fileRead', 'fileWrite', 'fileReadBytes', 'fileWriteBytes',
  'bytesLen', 'bytesAt', 'bytesToText', 'bytesFromText', 'bytesBase64', 'env',
]);

/** Top-level names declared by the program itself (a user function named `render` or `fetch` is not a builtin). */
function topLevelDeclaredNames(program: Program): Set<string> {
  const names = new Set<string>();
  for (const st of program.body) {
    if (st.kind === 'func' || st.kind === 'let') names.add(st.name);
  }
  return names;
}

/** Heuristic used by editor diagnostics: does the program use server-mode builtins (req/res/session/db/...)? */
function programUsesServerBuiltins(program: Program): boolean {
  const declared = topLevelDeclaredNames(program);
  let found = false;
  walkAstObjects(program, (obj) => {
    if (found || obj.kind !== 'call') return;
    const callee = obj.callee as { kind?: string; name?: string; object?: { kind?: string; name?: string } } | undefined;
    if (!callee) return;
    if (
      callee.kind === 'ident' &&
      typeof callee.name === 'string' &&
      SERVER_BUILTIN_MARKERS.has(callee.name) &&
      !declared.has(callee.name)
    ) {
      found = true;
    }
    if (
      callee.kind === 'member' &&
      callee.object &&
      callee.object.kind === 'ident' &&
      typeof callee.object.name === 'string' &&
      !declared.has(callee.object.name) &&
      (callee.object.name === 'req' || callee.object.name === 'res' || callee.object.name === 'session')
    ) {
      found = true;
    }
  });
  return found;
}

const WEB_BUILTIN_MARKERS = new Set([
  'fetch', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
  'onHashChange', 'onPopState', 'sseOpen', 'sseClose', 'wsOpen', 'wsSend', 'wsClose',
  'localStorageGet', 'localStorageSet', 'localStorageRemove',
  'sessionStorageGet', 'sessionStorageSet', 'sessionStorageRemove',
  'hashGet', 'hashSet', 'pathGet', 'pushPath', 'replacePath',
]);

/** Heuristic used by editor diagnostics: does the program use web-mode APIs (dom.*, timers, storage, async/await, ...)? */
function programUsesWebApis(program: Program): boolean {
  const declared = topLevelDeclaredNames(program);
  let found = false;
  walkAstObjects(program, (obj) => {
    if (found) return;
    if (obj.kind === 'await' || (obj.kind === 'func' && obj.async === true)) {
      found = true;
      return;
    }
    if (obj.kind !== 'call') return;
    const callee = obj.callee as { kind?: string; name?: string; object?: { kind?: string; name?: string } } | undefined;
    if (!callee) return;
    if (
      callee.kind === 'ident' &&
      typeof callee.name === 'string' &&
      WEB_BUILTIN_MARKERS.has(callee.name) &&
      !declared.has(callee.name)
    ) {
      found = true;
    }
    if (
      callee.kind === 'member' &&
      callee.object &&
      callee.object.kind === 'ident' &&
      typeof callee.object.name === 'string' &&
      callee.object.name === 'dom' &&
      !declared.has('dom')
    ) {
      found = true;
    }
  });
  return found;
}

// Same names/precedence as DEFAULT_ENTRY_CANDIDATES in webbuild.ts (kept here to avoid a cycle:
// webbuild.ts imports this module).
const WEB_ENTRY_CANDIDATES = ['app.bloodscript', 'main.bloodscript', 'index.bloodscript', 'app.bs', 'main.bs', 'index.bs'];

/** Mirrors findEntry(): the web entry of a folder is the first candidate name, or its only source file. */
function webEntryInDir(dir: string): string | null {
  for (const name of WEB_ENTRY_CANDIDATES) {
    const candidate = path.join(dir, name);
    try {
      if (fs.statSync(candidate).isFile()) return path.resolve(candidate);
    } catch {
      // try the next name
    }
  }
  try {
    const sources = fs
      .readdirSync(dir)
      .filter((f) => /\.(bloodscript|bs)$/i.test(f) && fs.statSync(path.join(dir, f)).isFile())
      .sort();
    if (sources.length === 1) return path.resolve(dir, sources[0]);
  } catch {
    // unreadable folder: no project context
  }
  return null;
}

/** A web entry (`app.bs` and friends) next to `index.html` is compiled in web mode by `dev` / `web build`. */
function isWebProjectEntry(abs: string): boolean {
  const dir = path.dirname(abs);
  try {
    if (!fs.statSync(path.join(dir, 'index.html')).isFile()) return false;
  } catch {
    return false;
  }
  const entry = webEntryInDir(dir);
  return entry !== null && entry.toLowerCase() === abs.toLowerCase();
}

function collectPageCalls(program: Program): (Expr & { kind: 'call' })[] {
  const calls: (Expr & { kind: 'call' })[] = [];
  walkAstObjects(program, (obj) => {
    if (obj.kind !== 'call' || !Array.isArray(obj.args) || obj.args.length !== 1) return;
    const callee = obj.callee as { kind?: string; name?: string } | undefined;
    const arg = obj.args[0] as { kind?: string; value?: unknown } | undefined;
    if (callee && callee.kind === 'ident' && callee.name === 'page' && arg && arg.kind === 'string' && typeof arg.value === 'string') {
      calls.push(obj as unknown as Expr & { kind: 'call' });
    }
  });
  return calls;
}

/**
 * Loads every `.bhtml` page referenced by `page("...")` calls (recursively for partials) and appends
 * each compiled page function to the server program. Page AST positions are encoded into reserved
 * virtual line ranges so diagnostics can be mapped back to the .bhtml file and line.
 */
function expandServerPages(program: Program, baseDir: string, readFile?: (abs: string) => string | undefined): PageExpansion {
  const pages: PageEntry[] = [];
  const byAbs = new Map<string, PageEntry>();
  const loading: string[] = [];

  const loadPage = (file: string, from: PageEntry | undefined, callArg: { line: number; col: number }): void => {
    if (!/\.bhtml$/i.test(file)) return; // invalid paths are reported by the checker
    const r = resolvePagePath(baseDir, file);
    if (loading.includes(r.abs)) {
      const pos = from ? remapPagePosition(from.lineMap, callArg.line, callArg.col) : { line: callArg.line, col: callArg.col };
      const diag: Diagnostic = { ...pos, message: `page() cycle: '${r.rel}' is already being rendered` };
      if (from) diag.file = from.rel;
      throw new CompileError([diag]);
    }
    if (byAbs.has(r.abs)) return;
    if (!fs.existsSync(r.abs) || !fs.statSync(r.abs).isFile()) return; // reported by the checker
    loading.push(r.abs);
    try {
      const overlaySrc = readFile ? readFile(r.abs) : undefined;
      const src = overlaySrc !== undefined ? overlaySrc : fs.readFileSync(r.abs, 'utf8');
      const compiled = compileBhtmlPage(src, r.fnName);
      if (compiled.errors.length > 0) {
        throw new CompileError(compiled.errors.map((e) => ({ line: e.line, col: e.col, message: e.message, file: r.rel })));
      }
      let pageProgram: Program;
      try {
        pageProgram = parse(compiled.source);
      } catch (e) {
        if (e instanceof CompileError) {
          throw new CompileError(
            e.diagnostics.map((d) => {
              const pos = remapPagePosition(compiled.lineMap, d.line, d.col);
              return { ...pos, message: d.message, file: r.rel };
            }),
          );
        }
        throw e;
      }
      const entry: PageEntry = { abs: r.abs, rel: r.rel, fnName: r.fnName, index: pages.length, lineMap: compiled.lineMap, program: pageProgram };
      pages.push(entry);
      byAbs.set(r.abs, entry);
      for (const call of collectPageCalls(pageProgram)) {
        const arg = call.args[0] as Expr & { kind: 'string' };
        loadPage(arg.value, entry, { line: arg.line, col: arg.col });
      }
    } finally {
      loading.pop();
    }
  };

  for (const call of collectPageCalls(program)) {
    const arg = call.args[0] as Expr & { kind: 'string' };
    loadPage(arg.value, undefined, { line: arg.line, col: arg.col });
  }

  for (const page of pages) {
    encodePageAst(page.program, page.lineMap, page.index);
    for (const stmt of page.program.body) program.body.push(stmt);
  }
  return { pages: pages.map(({ program: _program, ...rest }) => rest) };
}

function remapServerError(err: unknown, expansion: PageExpansion): unknown {
  if (!(err instanceof CompileError)) return err;
  const diagnostics = err.diagnostics.map((d) => {
    const decoded = decodePageLine(d.line, expansion.pages.length);
    if (!decoded) return d;
    const page = expansion.pages[decoded.pageIndex];
    return { ...d, line: decoded.line, col: d.col, file: page.rel };
  });
  return new CompileError(diagnostics);
}

function checkServerProgram(program: Program, baseDir: string, expansion: PageExpansion): ServerOutput {
  try {
    const res = check(program, { serverBaseDir: baseDir });
    return generateServer(res);
  } catch (e) {
    throw remapServerError(e, expansion);
  }
}

/**
 * Compiles BloodScript in server mode to Blood source for a native HTTP server executable.
 * baseDir is the directory of the entry file (render() templates and page() files resolve relative to it).
 */
export function compileServer(source: string, baseDir: string): ServerOutput {
  const program = parse(source);
  const expansion = expandServerPages(program, baseDir);
  return checkServerProgram(program, baseDir, expansion);
}

/**
 * File-based server compile: bundles `import { ... } from "./x.bs"` modules (dependency functions and
 * globals get a module prefix) before server checking/codegen. Used by `bloodscript serve/build --target server`.
 */
export function compileServerFile(entryPath: string): ServerOutput {
  const abs = path.resolve(entryPath);
  const baseDir = path.dirname(abs);
  const program = bundleProgram(abs);
  const expansion = expandServerPages(program, baseDir);
  return checkServerProgram(program, baseDir, expansion);
}

export interface CompileTestOptions {
  /** Only run tests whose name contains this substring. */
  filter?: string;
  /** Backend used to run the tests (default 'blood' native through Blood). */
  backend?: 'blood' | 'js';
}

export interface CompiledTest {
  backend: 'blood' | 'js';
  /** Standalone program: runs top-level code, then each registered test, printing TAP-style lines. */
  code: string;
  /** Number of registered tests after filtering. */
  tests: number;
}

/** Compiles a `*.test.bs` file in test mode (`test`, `assert`, `assertEq` enabled) with a generated test harness. */
export function compileTestFile(entryPath: string, options: CompileTestOptions = {}): CompiledTest {
  const program = bundleProgram(path.resolve(entryPath));
  const res = check(program, { test: true });
  const filter = options.filter ?? '';
  if (filter.length > 0) res.tests = res.tests.filter((t) => t.name.includes(filter));
  const backend = options.backend ?? 'blood';
  if (backend === 'js') {
    return { backend, code: generateJs(res, { testHarness: true }), tests: res.tests.length };
  }
  return { backend, code: generate(res, { testHarness: true }), tests: res.tests.length };
}

function findServerEntryForPage(pageAbs: string): string | null {
  let dir = path.dirname(pageAbs);
  const root = path.parse(dir).root;
  for (let depth = 0; depth < 6; depth++) {
    for (const name of ['server.bloodscript', 'server.bs']) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate) && path.resolve(candidate) !== path.resolve(pageAbs)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir || parent === root) break;
    dir = parent;
  }
  return null;
}

export interface EditorDiagnostic {
  line: number;
  col: number;
  severity: 'error' | 'warning';
  message: string;
  code?: string;
  /** Absolute path when the diagnostic belongs to another file (for example a .bhtml page). */
  file?: string;
}

/**
 * Editor/LSP diagnostics for a file: bundling + checking errors plus optional lint warnings.
 * `overlay` supplies unsaved buffer contents for open files (absolute path -> text).
 * `.bloodscript` files that use server-mode builtins are checked in server mode; `.bhtml` pages are
 * compiled and checked as server page code. Web-mode sources (a web project entry next to
 * `index.html`, files using web APIs, or `// @web`) are checked in web mode, so top-level state,
 * `dom.*`, `Event`/`Element` and async are valid there. Never throws for source errors; returns diagnostics.
 */
export function diagnoseFile(entryPath: string, options: { overlay?: (abs: string) => string | undefined; lint?: boolean } = {}): EditorDiagnostic[] {
  const abs = path.resolve(entryPath);
  const out: EditorDiagnostic[] = [];
  const baseDir = path.dirname(abs);
  let buffer = options.overlay ? options.overlay(abs) : undefined;
  if (buffer === undefined) {
    try {
      if (fs.existsSync(abs)) buffer = fs.readFileSync(abs, 'utf8');
    } catch {
      buffer = undefined;
    }
  }
  const isBhtml = /\.bhtml$/i.test(abs);

  if (isBhtml) {
    if (buffer === undefined) {
      return [{ line: 1, col: 1, severity: 'error', message: `file not found: ${abs}` }];
    }
    // Prefer checking the page together with the nearest server.bloodscript / server.bs program, so
    // server globals, helper functions and partial paths resolve exactly as they do at compile time.
    const serverEntry = findServerEntryForPage(abs);
    if (serverEntry) {
      const entryBase = path.dirname(serverEntry);
      try {
        const entryProgram = bundleProgram(serverEntry, options.overlay);
        const overlayRead = (p: string): string | undefined => {
          if (path.resolve(p) === abs) return buffer;
          return options.overlay ? options.overlay(p) : undefined;
        };
        const expansion = expandServerPages(entryProgram, entryBase, overlayRead);
        if (expansion.pages.some((p) => p.abs === abs)) {
          try {
            check(entryProgram, { serverBaseDir: entryBase });
          } catch (e) {
            const mapped = remapServerError(e, expansion);
            if (!(mapped instanceof CompileError)) throw mapped;
            for (const d of mapped.diagnostics) {
              const fileAbs = d.file ? path.resolve(entryBase, d.file) : serverEntry;
              if (fileAbs === abs) out.push({ line: d.line, col: d.col, severity: 'error', message: d.message });
            }
          }
          return out;
        }
      } catch (e) {
        if (e instanceof CompileError) {
          const diags: EditorDiagnostic[] = [];
          for (const d of e.diagnostics) {
            const fileAbs = d.file ? path.resolve(entryBase, d.file) : serverEntry;
            if (fileAbs === abs) diags.push({ line: d.line, col: d.col, severity: 'error', message: d.message });
          }
          if (diags.length > 0) return diags;
        }
        // otherwise fall back to the standalone page check below
      }
    }
    const fnName = pageFnName(path.basename(abs));
    const compiled = compileBhtmlPage(buffer, fnName);
    if (compiled.errors.length > 0) {
      for (const e of compiled.errors) out.push({ line: e.line, col: e.col, severity: 'error', message: e.message });
      return out;
    }
    let pageProgram: Program;
    try {
      pageProgram = parse(compiled.source);
    } catch (e) {
      if (e instanceof CompileError) {
        for (const d of e.diagnostics) {
          const pos = remapPagePosition(compiled.lineMap, d.line, d.col);
          out.push({ line: pos.line, col: pos.col, severity: 'error', message: d.message });
        }
        return out;
      }
      throw e;
    }
    encodePageAst(pageProgram, compiled.lineMap, 0);
    // Pages run under server.bloodscript's dbOpen(); allow db* in editor diagnostics of the page alone.
    for (const st of parse('dbOpen("editor-preview.db");\n').body) pageProgram.body.unshift(st);
    try {
      check(pageProgram, { serverBaseDir: baseDir });
    } catch (e) {
      if (e instanceof CompileError) {
        for (const d of e.diagnostics) {
          const dec = decodePageLine(d.line, 1);
          out.push({ line: dec ? dec.line : 1, col: d.col, severity: 'error', message: d.message });
        }
      } else {
        out.push({ line: 1, col: 1, severity: 'error', message: `internal compiler error: ${(e as Error).message}` });
      }
    }
    return out;
  }

  if (options.lint !== false && buffer !== undefined && buffer.length > 0) {
    try {
      for (const d of lintSource(buffer)) {
        out.push({ line: d.line, col: d.col, severity: 'warning', message: d.message, code: d.rule });
      }
    } catch {
      // syntax errors are reported by the bundler/checker pass below
    }
  }
  const pushCompileError = (e: CompileError): void => {
    for (const d of e.diagnostics) {
      const fileAbs = d.file ? path.resolve(baseDir, d.file) : abs;
      const ed: EditorDiagnostic = { line: d.line, col: d.col, severity: 'error', message: d.message };
      if (fileAbs !== abs) ed.file = fileAbs;
      out.push(ed);
    }
  };
  try {
    const program = bundleProgram(abs, options.overlay);
    const serverDirective = buffer !== undefined && /^\s*\/\/\s*@server\b/m.test(buffer);
    const webDirective = buffer !== undefined && /^\s*\/\/\s*@web\b/m.test(buffer);
    if (serverDirective || programUsesServerBuiltins(program)) {
      const expansion = expandServerPages(program, baseDir, options.overlay);
      try {
        check(program, { serverBaseDir: baseDir });
      } catch (e) {
        const mapped = remapServerError(e, expansion);
        if (mapped instanceof CompileError) pushCompileError(mapped);
        else throw mapped;
      }
    } else if (webDirective || programUsesWebApis(program) || isWebProjectEntry(abs)) {
      check(program, { web: true });
    } else {
      check(program);
    }
  } catch (e) {
    if (e instanceof CompileError) pushCompileError(e);
    else out.push({ line: 1, col: 1, severity: 'error', message: `internal compiler error: ${(e as Error).message}` });
  }
  return out;
}
