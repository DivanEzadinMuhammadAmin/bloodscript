// Native module bundler for Blood targets (strict + server): resolves relative `import { ... } from "./x.bs"`
// between files, rejects cycles/missing exports/duplicate or nested imports, renames every module's
// top-level functions and globals with a module prefix (the entry module keeps its names) and merges
// everything into one Program that the normal checker/codegen accepts.
import fs from 'node:fs';
import path from 'node:path';
import { parse } from './parser.ts';
import { CompileError, type Diagnostic } from './diagnostics.ts';
import type { Expr, Stmt, TypeNode, Program, ArrowParam } from './ast.ts';
import { resolvePackageImport } from './pkg.ts';

interface LoadedModule {
  abs: string;
  rel: string;
  id: number;
  program: Program;
  exports: Set<string>;
  /**
   * Map from the names visible at module top level to rewritten names:
   * - own top-level functions/vars -> `__modN_name` for dependencies (unprefixed for the entry)
   * - imported local names -> the exporting module's prefixed name
   */
  renames: Map<string, string>;
}

function failModule(rel: string, pos: { line: number; col: number }, message: string): never {
  throw new CompileError([{ line: pos.line, col: pos.col, message: `[${rel}] ${message}` }]);
}

function topLevelNames(program: Program): { funcs: Map<string, { line: number; col: number }>; vars: Map<string, { kind: string; line: number; col: number }> } {
  const funcs = new Map<string, { line: number; col: number }>();
  const vars = new Map<string, { kind: string; line: number; col: number }>();
  for (const s of program.body) {
    if (s.kind === 'func') funcs.set(s.name, s);
    else if (s.kind === 'let') vars.set(s.name, { kind: s.declKind, line: s.line, col: s.col });
  }
  return { funcs, vars };
}

function exportsOf(program: Program): Set<string> {
  const { funcs, vars } = topLevelNames(program);
  const out = new Set<string>();
  for (const name of funcs.keys()) out.add(name);
  for (const [name, info] of vars) if (info.kind === 'const') out.add(name);
  return out;
}

/** Finds import statements that are not direct children of the module body. */
function findNestedImport(program: Program): Stmt | null {
  const walkStmt = (s: Stmt): Stmt | null => {
    if (s.kind === 'import') return s;
    switch (s.kind) {
      case 'block':
        for (const st of s.body) {
          const b = walkStmt(st);
          if (b) return b;
        }
        return null;
      case 'if': {
        const b = walkStmt(s.consequent);
        if (b) return b;
        return s.alternate ? walkStmt(s.alternate) : null;
      }
      case 'switch':
        for (const c of s.cases) for (const st of c.body) {
          const b = walkStmt(st);
          if (b) return b;
        }
        return null;
      case 'dowhile':
      case 'while':
      case 'forof':
        return walkStmt(s.body);
      case 'for':
        return walkStmt(s.body);
      case 'try':
        for (const st of s.body) {
          const b = walkStmt(st);
          if (b) return b;
        }
        for (const st of s.catchBody) {
          const b = walkStmt(st);
          if (b) return b;
        }
        return null;
      case 'func':
        for (const st of s.body) {
          const b = walkStmt(st);
          if (b) return b;
        }
        return null;
      case 'let':
        return s.init ? findNestedImportExpr(s.init) : null;
      case 'expr':
        return findNestedImportExpr(s.expr);
      case 'return':
        return s.value ? findNestedImportExpr(s.value) : null;
      case 'throw':
        return findNestedImportExpr(s.value);
      default:
        return null;
    }
  };
  const findNestedImportExpr = (e: Expr): Stmt | null => {
    const found: { s: Stmt | null } = { s: null };
    const visit = (x: Expr): void => {
      if (found.s) return;
      if (x.kind === 'arrow') {
        if (x.exprBody) visit(x.exprBody);
        else for (const st of x.body) {
          const b = walkStmt(st);
          if (b) {
            found.s = b;
            return;
          }
        }
        return;
      }
      switch (x.kind) {
        case 'template':
          for (const p of x.parts) if (typeof p !== 'string') visit(p);
          return;
        case 'unary':
          visit(x.expr);
          return;
        case 'update':
          visit(x.target);
          return;
        case 'binary':
        case 'logical':
          visit(x.left);
          visit(x.right);
          return;
        case 'cond':
          visit(x.test);
          visit(x.consequent);
          visit(x.alternate);
          return;
        case 'call':
          visit(x.callee);
          for (const a of x.args) visit(a);
          return;
        case 'member':
          visit(x.object);
          return;
        case 'index':
          visit(x.object);
          visit(x.index);
          return;
        case 'array':
          for (const el of x.elements) visit(el);
          return;
        case 'object':
          for (const f of x.fields) visit(f.value);
          return;
        case 'assign':
          visit(x.target);
          visit(x.value);
          return;
        default:
          return;
      }
    };
    visit(e);
    return found.s;
  };
  for (const s of program.body) {
    if (s.kind === 'import') continue;
    const nested = walkStmt(s);
    if (nested) return nested;
  }
  return null;
}

/** Scope-aware identifier rewriter for one module. */
class ModuleRewriter {
  renames: Map<string, string>;

  constructor(renames: Map<string, string>) {
    this.renames = renames;
  }

  private lookup(name: string, scope: Set<string>): string {
    if (scope.has(name)) return name;
    return this.renames.get(name) ?? name;
  }

  private typeNode(_t: TypeNode | undefined): void {
    // Type annotations only mention built-in type constructors (no user-named types).
  }

  func(s: Stmt & { kind: 'func' }): void {
    const scope = new Set<string>();
    for (const p of s.params) {
      this.typeNode(p.typeNode);
      scope.add(p.name);
    }
    this.typeNode(s.returnType);
    this.blockBody(s.body, scope);
  }

  private blockBody(stmts: Stmt[], parentScope: Set<string>): void {
    const scope = new Set(parentScope);
    for (const s of stmts) this.stmt(s, scope, true);
  }

  /** Rewrites a statement; `scope` is the current lexical scope (mutated for let/var declarations in blocks). */
  stmt(s: Stmt, scope: Set<string>, declareInScope: boolean): void {
    switch (s.kind) {
      case 'import':
        return;
      case 'let': {
        this.typeNode(s.typeNode);
        if (s.init) {
          s.init = this.expr(s.init, scope);
        }
        if (declareInScope) scope.add(s.name);
        return;
      }
      case 'expr':
        s.expr = this.expr(s.expr, scope);
        return;
      case 'block':
        this.blockBody(s.body, scope);
        return;
      case 'if':
        s.test = this.expr(s.test, scope);
        this.scopedStmt(s.consequent, scope);
        if (s.alternate) this.scopedStmt(s.alternate, scope);
        return;
      case 'switch':
        s.disc = this.expr(s.disc, scope);
        for (const c of s.cases) {
          if (c.test) c.test = this.expr(c.test, scope);
          this.blockBody(c.body, scope);
        }
        return;
      case 'dowhile':
        this.scopedStmt(s.body, scope);
        s.test = this.expr(s.test, scope);
        return;
      case 'throw':
        s.value = this.expr(s.value, scope);
        return;
      case 'try': {
        this.blockBody(s.body, scope);
        const catchScope = new Set(scope);
        if (s.catchVar !== undefined) catchScope.add(s.catchVar);
        this.blockBody(s.catchBody, catchScope);
        return;
      }
      case 'while':
        s.test = this.expr(s.test, scope);
        this.scopedStmt(s.body, scope);
        return;
      case 'for': {
        const loopScope = new Set(scope);
        if (s.init) {
          if (s.init.kind === 'let') this.stmt(s.init, loopScope, true);
          else s.init.expr = this.expr(s.init.expr, scope);
        }
        if (s.test) s.test = this.expr(s.test, loopScope);
        if (s.update) s.update = this.expr(s.update, loopScope);
        this.scopedStmt(s.body, loopScope, true);
        return;
      }
      case 'forof': {
        s.iterable = this.expr(s.iterable, scope);
        const loopScope = new Set(scope);
        loopScope.add(s.name);
        this.scopedStmt(s.body, loopScope, true);
        return;
      }
      case 'return':
        if (s.value) s.value = this.expr(s.value, scope);
        return;
      case 'break':
      case 'continue':
      case 'func':
        // nested functions are rejected by the checker
        return;
    }
  }

  private scopedStmt(s: Stmt, parentScope: Set<string>, predeclare = false): void {
    if (s.kind === 'block') {
      this.blockBody(s.body, parentScope);
      return;
    }
    const scope = predeclare ? parentScope : new Set(parentScope);
    this.stmt(s, scope, false);
  }

  private arrow(a: Expr & { kind: 'arrow' }, scope: Set<string>): void {
    const inner = new Set(scope);
    for (const p of a.params as ArrowParam[]) {
      this.typeNode(p.typeNode);
      inner.add(p.name);
    }
    if (a.exprBody) {
      a.exprBody = this.expr(a.exprBody, inner);
    } else {
      this.blockBody(a.body, inner);
    }
  }

  expr(e: Expr, scope: Set<string>): Expr {
    switch (e.kind) {
      case 'number':
      case 'float':
      case 'string':
      case 'boolean':
      case 'null':
      case 'ident':
        if (e.kind === 'ident') {
          const nn = this.lookup(e.name, scope);
          if (nn !== e.name) e.name = nn;
        }
        return e;
      case 'template':
        e.parts = e.parts.map((p) => (typeof p === 'string' ? p : this.expr(p, scope)));
        return e;
      case 'unary':
        e.expr = this.expr(e.expr, scope);
        return e;
      case 'update':
        e.target = this.expr(e.target, scope);
        return e;
      case 'binary':
      case 'logical':
        e.left = this.expr(e.left, scope);
        e.right = this.expr(e.right, scope);
        return e;
      case 'cond':
        e.test = this.expr(e.test, scope);
        e.consequent = this.expr(e.consequent, scope);
        e.alternate = this.expr(e.alternate, scope);
        return e;
      case 'await':
        e.expr = this.expr(e.expr, scope);
        return e;
      case 'arrow':
        this.arrow(e, scope);
        return e;
      case 'call':
        e.callee = this.expr(e.callee, scope);
        e.args = e.args.map((a) => this.expr(a, scope));
        return e;
      case 'member':
        e.object = this.expr(e.object, scope);
        return e;
      case 'index':
        e.object = this.expr(e.object, scope);
        e.index = this.expr(e.index, scope);
        return e;
      case 'array':
        e.elements = e.elements.map((el) => this.expr(el, scope));
        return e;
      case 'object':
        for (const f of e.fields) f.value = this.expr(f.value, scope);
        return e;
      case 'assign':
        e.target = this.expr(e.target, scope);
        e.value = this.expr(e.value, scope);
        return e;
    }
  }
}

/**
 * Loads `entryPath` and every module it imports (transitively), checks modules and merges them into
 * one Program whose top-level names from dependency modules are prefixed with `__mod<N>_`.
 */
export function bundleProgram(entryPath: string, overlay?: (abs: string) => string | undefined): Program {
  const entryAbs = path.resolve(entryPath);
  let nextId = 0;
  const cache = new Map<string, LoadedModule>();
  const stack: string[] = [];
  const mergedModules: Stmt[][] = [];

  const loadModule = (abs: string): LoadedModule => {
    const cached = cache.get(abs);
    if (cached) return cached;
    const rel = path.relative(path.dirname(entryAbs), abs) || path.basename(abs);
    let source: string;
    const overlaid = overlay ? overlay(abs) : undefined;
    if (overlaid !== undefined) {
      source = overlaid;
    } else {
      try {
        source = fs.readFileSync(abs, 'utf8');
      } catch (err) {
        failModule(rel, { line: 1, col: 1 }, `cannot read module '${abs}': ${(err as Error).message}`);
      }
    }
    let program: Program;
    try {
      program = parse(source);
    } catch (err) {
      if (err instanceof CompileError) {
        const diags: Diagnostic[] = err.diagnostics.map((d) => ({ line: d.line, col: d.col, message: `[${rel}] ${d.message}` }));
        throw new CompileError(diags);
      }
      throw err;
    }
    const nested = findNestedImport(program);
    if (nested) failModule(rel, nested, 'imports are only allowed at the top level of a module');
    const id = nextId++;
    const mod: LoadedModule = { abs, rel, id, program, exports: exportsOf(program), renames: new Map() };
    cache.set(abs, mod);
    stack.push(abs);

    const { funcs, vars } = topLevelNames(program);
    const topNames = new Set<string>([...funcs.keys(), ...vars.keys()]);
    const prefix = id === 0 ? '' : `__mod${id}_`;
    const renames = new Map<string, string>();
    if (id !== 0) {
      for (const n of topNames) renames.set(n, `${prefix}${n}`);
    }
    const imported = new Map<string, { line: number; col: number }>();
    const importStmts = program.body.filter((s): s is Stmt & { kind: 'import' } => s.kind === 'import');
    for (const imp of importStmts) {
      const isRelative = /^\.\.?\//.test(imp.specifier);
      let targetAbs: string;
      if (isRelative) {
        if (!/\.(bloodscript|bs)$/i.test(imp.specifier)) {
          failModule(rel, imp, `import path '${imp.specifier}' must end with .bloodscript or .bs`);
        }
        targetAbs = path.resolve(path.dirname(abs), imp.specifier);
        if (!fs.existsSync(targetAbs) || !fs.statSync(targetAbs).isFile()) {
          failModule(rel, imp, `module not found: '${imp.specifier}' (looked for ${targetAbs})`);
        }
      } else {
        const resolved = resolvePackageImport(abs, imp.specifier);
        if (!resolved.ok) failModule(rel, imp, resolved.error);
        targetAbs = resolved.target;
      }
      const cycleStart = stack.indexOf(targetAbs);
      if (cycleStart >= 0) {
        const names = [...stack.slice(cycleStart), targetAbs].map((p) => path.basename(p));
        failModule(rel, imp, `import cycle: ${names.join(' -> ')}`);
      }
      const target = loadModule(targetAbs);
      const targetPrefix = `__mod${target.id}_`;
      for (const n of imp.names) {
        if (imported.has(n.local) || topNames.has(n.local)) {
          failModule(rel, imp, `'${n.local}' is already declared in this module`);
        }
        imported.set(n.local, imp);
        if (!target.exports.has(n.imported)) {
          const exportsList = [...target.exports].sort();
          failModule(
            rel,
            imp,
            `module '${imp.specifier}' has no export named '${n.imported}' (exported: ${exportsList.join(', ') || '(none)'})`,
          );
        }
        renames.set(n.local, `${targetPrefix}${n.imported}`);
      }
    }
    mod.renames = renames;

    // Rewrite top-level declarations and remaining statements.
    const kept: Stmt[] = [];
    for (const s of program.body) {
      if (s.kind === 'import') continue;
      if (s.kind === 'func') {
        if (id !== 0) s.name = renames.get(s.name) ?? s.name;
        new ModuleRewriter(renames).func(s);
        kept.push(s);
        continue;
      }
      if (s.kind === 'let') {
        // Rewrite the initializer (references to imports / top-level names get their new names), then rename the binding.
        const rw = new ModuleRewriter(renames);
        rw.stmt(s, new Set(), false);
        if (id !== 0) s.name = renames.get(s.name) ?? s.name;
        kept.push(s);
        continue;
      }
      const rw = new ModuleRewriter(renames);
      rw.stmt(s, new Set(), true);
      kept.push(s);
    }
    stack.pop();
    mergedModules.push(kept);
    return mod;
  };

  loadModule(entryAbs);
  const body: Stmt[] = [];
  for (const stmts of mergedModules) body.push(...stmts);
  return { body };
}
