import type { ArrowParam, AssignOp, Decl, Expr, FnInfo, ObjectInfo, Pos, Stmt, Type } from './ast.ts';
import { primType, typeToString } from './ast.ts';
import type { CheckResult } from './checker.ts';
import { fieldBlood, mangle } from './checker.ts';
import type { WasmExportInfo } from './wasm_loader.ts';
import { CompileError, type Diagnostic } from './diagnostics.ts';
import { BLOOD_LIB_RUNTIME, BloodJsonEncoders, bloodTypeName } from './codegen_blood_runtime.ts';

interface LoopCtx {
  kind: 'while' | 'for' | 'forof' | 'switch';
  updateCode?: string;
}

interface CallbackCtx {
  retVar: string;
  retType: Type;
  nest: number;
}

export interface GenOptions {
  /** Emit @export wrappers for functions that are callable from WebAssembly/JavaScript. */
  wasmExports?: boolean;
  /** Test mode: main runs registered test() handlers, prints TAP-style results and returns 1 on failure. */
  testHarness?: boolean;
}

/** Blood runtime function for jsonString(s): a JSON-escaped string literal including the quotes. */
export const JSON_STRING_HELPER: string[] = [
  'priv fn bsw_hex_digit(v: u8) -> u8 {',
  "    if v < 10u8 { return '0' + v }",
  "    'a' + (v - 10u8)",
  '}',
  '',
  'priv fn bsw_json_string(s: str) -> str {',
  '    let out = std.bytes.Bytes.new()',
  "    out.push_byte('\"')",
  '    let i = 0u64',
  '    let n = s.len()',
  '    while i < n {',
  '        let b = s.byte(i)',
  "        if b == '\"' {",
  '            out.push_str("\\\\\\"")',
  "        } else if b == '\\\\' {",
  '            out.push_str("\\\\\\\\")',
  "        } else if b == '\\n' {",
  '            out.push_str("\\\\n")',
  "        } else if b == '\\r' {",
  '            out.push_str("\\\\r")',
  "        } else if b == '\\t' {",
  '            out.push_str("\\\\t")',
  '        } else if b == 8u8 {',
  '            out.push_str("\\\\b")',
  '        } else if b == 12u8 {',
  '            out.push_str("\\\\f")',
  '        } else if b < 32u8 {',
  '            out.push_str("\\\\u00")',
  '            out.push_byte(bsw_hex_digit(b / 16u8))',
  '            out.push_byte(bsw_hex_digit(b % 16u8))',
  '        } else {',
  '            out.push_byte(b)',
  '        }',
  '        i += 1u64',
  '    }',
  "    out.push_byte('\"')",
  '    out.to_str() ?? ""',
  '}',
];

// ---------------------------------------------------------------- AST walking

type ExprCb = (e: Expr) => void;
type StmtCb = (s: Stmt) => void;

function deepStmt(s: Stmt, onExpr: ExprCb, onStmt: StmtCb): void {
  onStmt(s);
  switch (s.kind) {
    case 'let':
      if (s.init) deepExpr(s.init, onExpr, onStmt);
      return;
    case 'expr':
      deepExpr(s.expr, onExpr, onStmt);
      return;
    case 'block':
      for (const st of s.body) deepStmt(st, onExpr, onStmt);
      return;
    case 'if':
      deepExpr(s.test, onExpr, onStmt);
      deepStmt(s.consequent, onExpr, onStmt);
      if (s.alternate) deepStmt(s.alternate, onExpr, onStmt);
      return;
    case 'switch':
      deepExpr(s.disc, onExpr, onStmt);
      for (const c of s.cases) {
        if (c.test) deepExpr(c.test, onExpr, onStmt);
        for (const st of c.body) deepStmt(st, onExpr, onStmt);
      }
      return;
    case 'dowhile':
      deepStmt(s.body, onExpr, onStmt);
      deepExpr(s.test, onExpr, onStmt);
      return;
    case 'throw':
      deepExpr(s.value, onExpr, onStmt);
      return;
    case 'try':
      for (const st of s.body) deepStmt(st, onExpr, onStmt);
      for (const st of s.catchBody) deepStmt(st, onExpr, onStmt);
      return;
    case 'while':
      deepExpr(s.test, onExpr, onStmt);
      deepStmt(s.body, onExpr, onStmt);
      return;
    case 'for':
      if (s.init) {
        if (s.init.kind === 'let') {
          if (s.init.init) deepExpr(s.init.init, onExpr, onStmt);
        } else {
          deepExpr(s.init.expr, onExpr, onStmt);
        }
      }
      if (s.test) deepExpr(s.test, onExpr, onStmt);
      if (s.update) deepExpr(s.update, onExpr, onStmt);
      deepStmt(s.body, onExpr, onStmt);
      return;
    case 'forof':
      deepExpr(s.iterable, onExpr, onStmt);
      deepStmt(s.body, onExpr, onStmt);
      return;
    case 'return':
      if (s.value) deepExpr(s.value, onExpr, onStmt);
      return;
    default:
      return;
  }
}

function deepExpr(e: Expr, onExpr: ExprCb, onStmt: StmtCb): void {
  onExpr(e);
  switch (e.kind) {
    case 'template':
      for (const p of e.parts) if (typeof p !== 'string') deepExpr(p, onExpr, onStmt);
      return;
    case 'unary':
      deepExpr(e.expr, onExpr, onStmt);
      return;
    case 'update':
      deepExpr(e.target, onExpr, onStmt);
      return;
    case 'binary':
    case 'logical':
      deepExpr(e.left, onExpr, onStmt);
      deepExpr(e.right, onExpr, onStmt);
      return;
    case 'cond':
      deepExpr(e.test, onExpr, onStmt);
      deepExpr(e.consequent, onExpr, onStmt);
      deepExpr(e.alternate, onExpr, onStmt);
      return;
    case 'await':
      deepExpr(e.expr, onExpr, onStmt);
      return;
    case 'arrow':
      if (e.exprBody) deepExpr(e.exprBody, onExpr, onStmt);
      else for (const st of e.body) deepStmt(st, onExpr, onStmt);
      return;
    case 'call':
      deepExpr(e.callee, onExpr, onStmt);
      for (const a of e.args) deepExpr(a, onExpr, onStmt);
      return;
    case 'member':
      deepExpr(e.object, onExpr, onStmt);
      return;
    case 'index':
      deepExpr(e.object, onExpr, onStmt);
      deepExpr(e.index, onExpr, onStmt);
      return;
    case 'array':
      for (const el of e.elements) deepExpr(el, onExpr, onStmt);
      return;
    case 'object':
      for (const f of e.fields) deepExpr(f.value, onExpr, onStmt);
      return;
    case 'assign':
      deepExpr(e.target, onExpr, onStmt);
      deepExpr(e.value, onExpr, onStmt);
      return;
    default:
      return;
  }
}

// ---------------------------------------------------------------- throw / effect analysis

function arrowCanThrow(a: Expr & { kind: 'arrow' }, throwFns: Set<string>): boolean {
  if (a.exprBody) return exprCanThrow(a.exprBody, throwFns);
  return stmtsCanThrow(a.body, throwFns);
}

function exprCanThrow(e: Expr, throwFns: Set<string>): boolean {
  switch (e.kind) {
    case 'template':
      return e.parts.some((p) => typeof p !== 'string' && exprCanThrow(p, throwFns));
    case 'unary':
      return exprCanThrow(e.expr, throwFns);
    case 'update':
      return exprCanThrow(e.target, throwFns);
    case 'binary':
    case 'logical':
      return exprCanThrow(e.left, throwFns) || exprCanThrow(e.right, throwFns);
    case 'cond':
      return exprCanThrow(e.test, throwFns) || exprCanThrow(e.consequent, throwFns) || exprCanThrow(e.alternate, throwFns);
    case 'arrow':
      return false;
    case 'call': {
      if (e.builtin === 'test' && (e.webProp === 'assert' || e.webProp === 'assertEq')) return true;
      if (e.builtin === 'array') {
        const recv = e.callee.kind === 'member' ? e.callee.object : e.callee;
        if (exprCanThrow(recv, throwFns)) return true;
        for (const a of e.args) {
          if (a.kind === 'arrow') {
            if (arrowCanThrow(a, throwFns)) return true;
          } else if (exprCanThrow(a, throwFns)) {
            return true;
          }
        }
        return false;
      }
      if (e.fn && throwFns.has(e.fn.name)) return true;
      if (exprCanThrow(e.callee, throwFns)) return true;
      for (const a of e.args) if (exprCanThrow(a, throwFns)) return true;
      return false;
    }
    case 'member':
      return exprCanThrow(e.object, throwFns);
    case 'index':
      return exprCanThrow(e.object, throwFns) || exprCanThrow(e.index, throwFns);
    case 'array':
      return e.elements.some((el) => exprCanThrow(el, throwFns));
    case 'object':
      return e.fields.some((f) => exprCanThrow(f.value, throwFns));
    case 'assign':
      return exprCanThrow(e.target, throwFns) || exprCanThrow(e.value, throwFns);
    default:
      return false;
  }
}

function stmtCanThrow(s: Stmt, throwFns: Set<string>): boolean {
  switch (s.kind) {
    case 'let':
      return s.init ? exprCanThrow(s.init, throwFns) : false;
    case 'expr':
      return exprCanThrow(s.expr, throwFns);
    case 'block':
      return stmtsCanThrow(s.body, throwFns);
    case 'if':
      return exprCanThrow(s.test, throwFns) || stmtCanThrow(s.consequent, throwFns) || (s.alternate ? stmtCanThrow(s.alternate, throwFns) : false);
    case 'switch':
      if (exprCanThrow(s.disc, throwFns)) return true;
      return s.cases.some((c) => (c.test ? exprCanThrow(c.test, throwFns) : false) || stmtsCanThrow(c.body, throwFns));
    case 'dowhile':
      return stmtCanThrow(s.body, throwFns) || exprCanThrow(s.test, throwFns);
    case 'throw':
      return true;
    case 'try': {
      // A try whose body cannot raise BsThrow has an unreachable catch; the whole statement is inert.
      if (!stmtsCanThrow(s.body, throwFns)) return false;
      return stmtsCanThrow(s.catchBody, throwFns);
    }
    case 'while':
      return exprCanThrow(s.test, throwFns) || stmtCanThrow(s.body, throwFns);
    case 'for':
      return (
        (s.init ? (s.init.kind === 'let' ? (s.init.init ? exprCanThrow(s.init.init, throwFns) : false) : exprCanThrow(s.init.expr, throwFns)) : false) ||
        (s.test ? exprCanThrow(s.test, throwFns) : false) ||
        (s.update ? exprCanThrow(s.update, throwFns) : false) ||
        stmtCanThrow(s.body, throwFns)
      );
    case 'forof':
      return exprCanThrow(s.iterable, throwFns) || stmtCanThrow(s.body, throwFns);
    case 'return':
      return s.value ? exprCanThrow(s.value, throwFns) : false;
    default:
      return false;
  }
}

export function stmtsCanThrow(stmts: Stmt[], throwFns: Set<string>): boolean {
  for (const st of stmts) if (stmtCanThrow(st, throwFns)) return true;
  return false;
}

export interface BloodEffects {
  throwFns: Set<string>;
  randFns: Set<string>;
  clockFns: Set<string>;
  mainThrows: boolean;
  mainRand: boolean;
  mainClock: boolean;
}

/** Computes which functions can raise BsThrow and which need Random / Clock capabilities. */
export function analyzeEffects(res: CheckResult): BloodEffects {
  const calls = new Map<string, Set<string>>();
  const directRand = new Set<string>();
  const directClock = new Set<string>();
  let topCalls = new Set<string>();
  let topRand = false;
  let topClock = false;

  const scan = (stmts: Stmt[]): { c: Set<string>; r: boolean; k: boolean } => {
    const c = new Set<string>();
    let r = false;
    let k = false;
    for (const st of stmts) {
      deepStmt(
        st,
        (e) => {
          if (e.kind !== 'call') return;
          if (e.builtin === 'math' && e.webProp === 'random') r = true;
          if (e.builtin === 'global' && e.webProp === 'nowMs') k = true;
          if (e.fn) c.add(e.fn.name);
        },
        () => {},
      );
    }
    return { c, r, k };
  };

  for (const fn of res.fns) {
    const got = scan(fn.body);
    calls.set(fn.name, got.c);
    if (got.r) directRand.add(fn.name);
    if (got.k) directClock.add(fn.name);
  }
  const top = scan(res.topStmts);
  topCalls = top.c;
  topRand = top.r;
  topClock = top.k;

  const propagate = (direct: Set<string>): Set<string> => {
    const out = new Set<string>(direct);
    let changed = true;
    while (changed) {
      changed = false;
      for (const fn of res.fns) {
        if (out.has(fn.name)) continue;
        const cs = calls.get(fn.name);
        if (cs && [...cs].some((name) => out.has(name))) {
          out.add(fn.name);
          changed = true;
        }
      }
    }
    return out;
  };
  const randFns = propagate(directRand);
  const clockFns = propagate(directClock);
  const mainRand = topRand || [...topCalls].some((name) => randFns.has(name));
  const mainClock = topClock || [...topCalls].some((name) => clockFns.has(name));

  const throwFns = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const fn of res.fns) {
      if (throwFns.has(fn.name)) continue;
      if (stmtsCanThrow(fn.body, throwFns)) {
        throwFns.add(fn.name);
        changed = true;
      }
    }
  }
  const mainThrows = stmtsCanThrow(res.topStmts, throwFns);
  return { throwFns, randFns, clockFns, mainThrows, mainRand, mainClock };
}

function containsFunctionType(t: Type): boolean {
  switch (t.kind) {
    case 'function':
      return true;
    case 'optional':
      return containsFunctionType(t.elem);
    case 'array':
      return containsFunctionType(t.elem);
    case 'map':
      return containsFunctionType(t.value);
    case 'object':
      return t.fields.some((f) => containsFunctionType(f.type));
    default:
      return false;
  }
}

const STORED_FN_MESSAGE =
  'function-typed values and stored arrows are not supported on the Blood backend yet; use inline arrows in array methods or run with --backend js';

export function rejectStoredFunctions(res: CheckResult): void {
  const diags: Diagnostic[] = [];
  const report = (pos: Pos): void => {
    diags.push({ line: pos.line, col: pos.col, message: STORED_FN_MESSAGE });
  };
  const checkType = (t: Type, pos: Pos): void => {
    if (containsFunctionType(t)) report(pos);
  };
  for (const fn of res.fns) {
    for (const p of fn.params) checkType(p.type, p.pos);
    checkType(fn.returnType, fn.pos);
  }
  const scanStmts = (stmts: Stmt[]): void => {
    for (const st of stmts) {
      deepStmt(
        st,
        (e) => {
          if (e.kind === 'arrow') {
            for (const p of e.params) if (p.decl) checkType(p.decl.type, p);
          }
        },
        (s) => {
          if (s.kind === 'let' && s.decl) checkType(s.decl.type, s);
          if (s.kind === 'forof' && s.decl) checkType(s.decl.type, s);
        },
      );
    }
  };
  scanStmts(res.topStmts);
  for (const fn of res.fns) scanStmts(fn.body);
  if (diags.length > 0) throw new CompileError(diags);
}

// ---------------------------------------------------------------- exports

export function generate(res: CheckResult, options: GenOptions = {}): string {
  rejectStoredFunctions(res);
  return new Generator(res, options).run();
}

function isExportableType(t: Type): boolean {
  return t.kind === 'number' || t.kind === 'float' || t.kind === 'boolean';
}

/** Functions that can be exported to WebAssembly: no effects, scalar params, scalar-or-void return. */
export function exportableFunctions(res: CheckResult): WasmExportInfo[] {
  const eff = analyzeEffects(res);
  const out: WasmExportInfo[] = [];
  for (const fn of res.fns) {
    if (fn.name.startsWith('__mod')) continue;
    if (fn.usesStdio) continue;
    if (eff.throwFns.has(fn.name) || eff.randFns.has(fn.name) || eff.clockFns.has(fn.name)) continue;
    if (!fn.params.every((p) => isExportableType(p.type))) continue;
    if (fn.returnType.kind !== 'void' && !isExportableType(fn.returnType)) continue;
    out.push({
      name: fn.name,
      wasmName: `bs_${mangle(fn.name)}`,
      params: fn.params.map((p) => ({ name: p.name, type: p.type })),
      returnType: fn.returnType,
    });
  }
  return out;
}

function isScalar(t: Type): boolean {
  return t.kind === 'number' || t.kind === 'float' || t.kind === 'boolean' || t.kind === 'void';
}

function blockTerminates(stmts: Stmt[]): boolean {
  if (stmts.length === 0) return false;
  return stmtTerminates(stmts[stmts.length - 1]);
}

function stmtTerminates(s: Stmt): boolean {
  switch (s.kind) {
    case 'return':
    case 'throw':
      return true;
    case 'block':
      return blockTerminates(s.body);
    case 'if':
      return s.alternate !== undefined && stmtTerminates(s.consequent) && stmtTerminates(s.alternate);
    case 'switch':
      return s.cases.some((c) => c.test === null) && s.cases.every((c) => blockTerminates(c.body));
    case 'try':
      return blockTerminates(s.body) && blockTerminates(s.catchBody);
    default:
      return false;
  }
}

class Generator {
  res: CheckResult;
  options: GenOptions;
  effects: BloodEffects;
  lines: string[] = [];
  indent = 0;
  loops: LoopCtx[] = [];
  cbStack: CallbackCtx[] = [];
  narrowVars = new Map<number, string>();
  curFnReturn: Type | null = null;
  needJsonString = false;
  needLib = false;
  tmpCounter = 0;
  jsonEncoders = new BloodJsonEncoders();
  testHarness = false;

  constructor(res: CheckResult, options: GenOptions = {}) {
    this.res = res;
    this.options = options;
    this.effects = analyzeEffects(res);
    this.testHarness = options.testHarness === true;
  }

  line(text: string): void {
    this.lines.push('    '.repeat(this.indent) + text);
  }

  blank(): void {
    if (this.lines.length > 0 && this.lines[this.lines.length - 1] !== '') this.lines.push('');
  }

  open(header: string): void {
    this.line(`${header} {`);
    this.indent++;
  }

  close(): void {
    this.indent--;
    this.line('}');
  }

  useLib(): void {
    this.needLib = true;
    this.needJsonString = true;
  }

  fresh(prefix: string): string {
    return `__bs_${prefix}${++this.tmpCounter}`;
  }

  fail(pos: Pos, message: string): never {
    throw new CompileError([{ line: pos.line, col: pos.col, message }]);
  }

  run(): string {
    this.line('// Generated by BloodScript v0.1. Do not edit by hand.');
    this.line('namespace bs_script');
    this.blank();

    if (this.res.objects.length > 0) {
      for (const obj of this.res.objects) this.emitObjectStruct(obj);
      this.blank();
    }

    for (const fn of this.res.fns) {
      this.emitFunction(fn);
      this.blank();
    }

    if (this.options.wasmExports) {
      const exports = exportableFunctions(this.res);
      for (const ex of exports) this.emitExportWrapper(ex);
      if (exports.length > 0) this.blank();
    }

    this.emitMain();
    const runtime: string[] = [];
    if (this.needLib) {
      if (this.needJsonString) runtime.push(...JSON_STRING_HELPER, '');
      runtime.push(...BLOOD_LIB_RUNTIME, '');
      runtime.push(...this.jsonEncoders.render());
    } else if (this.needJsonString) {
      runtime.push(...JSON_STRING_HELPER, '');
    }
    const at = Math.min(3, this.lines.length);
    if (runtime.length > 0) this.lines.splice(at, 0, ...runtime);
    return this.lines.join('\n') + '\n';
  }

  emitExportWrapper(ex: WasmExportInfo): void {
    const fn = this.res.fnMap.get(ex.name) as FnInfo;
    const params = ex.params.map((p, i) => `p${i}: ${this.bloodType(p.type)}`).join(', ');
    let sig = `pub fn wrap_${mangle(ex.name)}(${params})`;
    if (ex.returnType.kind !== 'void') sig += ` -> ${this.bloodType(ex.returnType)}`;
    this.line(`@export("${ex.wasmName}")`);
    this.open(sig);
    const call = `${fn.blood}(${ex.params.map((_, i) => `p${i}`).join(', ')})`;
    this.line(ex.returnType.kind === 'void' ? call : `return ${call}`);
    this.close();
    this.blank();
  }

  emitObjectStruct(obj: ObjectInfo): void {
    this.open(`priv struct ${obj.name}`);
    for (const f of obj.fields) {
      this.line(`${fieldBlood(f.name)}: ${this.bloodType(f.type)}`);
    }
    this.close();
  }

  emitFunction(fn: FnInfo): void {
    const params = fn.params.map((p) => `${p.blood}: ${this.bloodType(p.type)}`).join(', ');
    let sig = `priv fn ${fn.blood}(${params})`;
    if (fn.returnType.kind !== 'void') sig += ` -> ${this.bloodType(fn.returnType)}`;
    const needs: string[] = [];
    if (fn.usesStdio) needs.push('std.sys.Stdio');
    if (this.effects.randFns.has(fn.name)) needs.push('std.sys.Random');
    if (this.effects.clockFns.has(fn.name)) needs.push('std.sys.Clock');
    if (needs.length > 0) sig += ` needs { ${needs.join(', ')} }`;
    const fails: string[] = [];
    if (fn.usesStdio) fails.push('std.sys.IoError');
    if (this.effects.throwFns.has(fn.name)) fails.push('BsThrow');
    if (fails.length > 0) sig += ` fails { ${fails.join(', ')} }`;
    this.open(sig);
    this.loops = [];
    this.cbStack = [];
    this.curFnReturn = fn.returnType;
    for (const st of fn.body) this.emitStmt(st);
    if (fn.returnType.kind !== 'void') {
      const last = this.lines.length > 0 ? this.lines[this.lines.length - 1].trim() : '';
      if (!last.startsWith('return')) this.line(`return ${this.defaultFor(fn.returnType)}`);
    }
    this.curFnReturn = null;
    this.loops = [];
    this.close();
  }

  emitMain(): void {
    const harness = this.testHarness;
    let sig = harness ? 'pub fn main() -> u8' : 'pub fn main()';
    const needs: string[] = [];
    if (this.res.main.usesStdio || harness) needs.push('std.sys.Stdio');
    if (this.effects.mainRand) needs.push('std.sys.Random');
    if (this.effects.mainClock) needs.push('std.sys.Clock');
    if (needs.length > 0) sig += ` needs { ${needs.join(', ')} }`;
    const fails: string[] = [];
    if (this.res.main.usesStdio || harness) fails.push('std.sys.IoError');
    if (this.effects.mainThrows) fails.push('BsThrow');
    if (fails.length > 0) sig += ` fails { ${fails.join(', ')} }`;
    this.open(sig);
    this.loops = [];
    this.cbStack = [];
    this.curFnReturn = null;
    for (const st of this.res.topStmts) this.emitStmt(st);
    if (harness) this.emitTestHarness();
    this.loops = [];
    this.close();
  }

  /** Emits the TAP-style test runner body for `test("name", handler)` registrations. */
  emitTestHarness(): void {
    const tests = this.res.tests;
    this.line('let __bs_pass: i64 = 0i64');
    this.line('let __bs_fail: i64 = 0i64');
    tests.forEach((t, idx) => {
      const n = idx + 1;
      const nm = escapeStringBody(t.name);
      const fn = t.handler;
      const canThrow = this.effects.throwFns.has(fn.name);
      const call = `${fn.blood}()${fn.usesStdio || canThrow ? '?' : ''}`;
      if (canThrow) {
        const okVar = this.fresh('ok');
        this.line(`let ${okVar}: bool = true`);
        this.line('try {');
        this.indent++;
        this.line(call);
        this.indent--;
        this.line('} catch {');
        this.indent++;
        this.line('BsThrow { msg } => {');
        this.indent++;
        this.line(`${okVar} = false`);
        this.line('__bs_fail += 1i64');
        this.line(`std.sys.Stdio.write_out("not ok ${n} - ${nm}: \${msg}\\n")?`);
        this.indent--;
        this.line('}');
        if (fn.usesStdio) this.line('_ => ?');
        this.indent--;
        this.line('}');
        this.line(`if ${okVar} {`);
        this.indent++;
        this.line('__bs_pass += 1i64');
        this.line(`std.sys.Stdio.write_out("ok ${n} - ${nm}\\n")?`);
        this.indent--;
        this.line('}');
      } else {
        this.line(call);
        this.line('__bs_pass += 1i64');
        this.line(`std.sys.Stdio.write_out("ok ${n} - ${nm}\\n")?`);
      }
    });
    this.line(`std.sys.Stdio.write_out("1..${tests.length}\\n# tests ${tests.length}\\n# pass \${__bs_pass}\\n# fail \${__bs_fail}\\n")?`);
    this.line('if __bs_fail > 0i64 { return 1u8 }');
    this.line('0u8');
  }

  /** Test-mode built-in calls: assertions throw BsThrow; test() registration is a compile-time no-op. */
  testCall(e: Expr & { kind: 'call' }): string {
    const prop = e.webProp ?? '';
    if (prop === 'test') return '()';
    this.useLib();
    if (prop === 'assert') {
      const cond = this.expr(e.args[0]);
      const msg = `std.text.concat("assertion failed: ", ${this.expr(e.args[1])})`;
      return `{\n    if !(${cond}) {\n        fail BsThrow { msg: ${msg} }\n    }\n    ()\n}`;
    }
    const t = e.args[0].ty as Type;
    const a = this.fresh('a');
    const b = this.fresh('e');
    const bt = this.bloodType(t);
    const fmt = (name: string): string => (t.kind === 'float' ? `bs_f64_text(${name})` : `"\${${name}}"`);
    const parts = [`"assertEq failed: "`, this.expr(e.args[2]), `" (got "`, fmt(a), `", expected "`, fmt(b), `")"`];
    let msg = parts[0];
    for (let i = 1; i < parts.length; i++) msg = `std.text.concat(${msg}, ${parts[i]})`;
    return `{\n    let ${a}: ${bt} = ${this.expr(e.args[0])}\n    let ${b}: ${bt} = ${this.expr(e.args[1])}\n    if ${a} != ${b} {\n        fail BsThrow { msg: ${msg} }\n    }\n    ()\n}`;
  }

  bloodType(t: Type): string {
    if (t.kind === 'function') throw new Error(`internal: ${STORED_FN_MESSAGE}`);
    return bloodTypeName(t);
  }

  /** One `${...}` interpolation for console.log / templates / string concatenation; floats print like JS. */
  interpPart(e: Expr, code?: string): string {
    const c = code ?? this.expr(e);
    const t = e.ty as Type | undefined;
    if (t && t.kind === 'float') {
      this.useLib();
      return `\${bs_f64_text(${c})}`;
    }
    return `\${${c}}`;
  }

  defaultFor(t: Type): string {
    switch (t.kind) {
      case 'number':
        return '0i64';
      case 'float':
        return '0.0f64';
      case 'string':
        return '""';
      case 'boolean':
        return 'false';
      case 'array':
        return `Vec.new<${this.bloodType(t.elem)}>()`;
      case 'map':
        return `Map.new<${this.bloodType(t.key)}, ${this.bloodType(t.value)}>()`;
      case 'set':
        return `Set.new<${this.bloodType(t.elem)}>()`;
      case 'optional':
        return '.None';
      case 'json':
        return '.JNull';
      case 'bytes':
        return 'Vec.new<u8>()';
      case 'void':
        return '()';
      default:
        return '// unreachable';
    }
  }

  /** Copy code for reading a value of type `t` stored at `code` (clones non-scalars). */
  copy(t: Type, code: string): string {
    return isScalar(t) ? code : `(${code}).clone()`;
  }

  /** Emits `e` coerced to `target`: wraps values into `.Some(...)` / `.None` when target is optional. */
  coerce(target: Type, e: Expr): string {
    if (target.kind !== 'optional') return this.expr(e);
    const src = e.ty as Type | undefined;
    if (src && src.kind === 'optional') return this.expr(e);
    if (e.kind === 'null' || (src && src.kind === 'null')) return '.None';
    return `.Some(${this.expr(e)})`;
  }

  // ------------------------------------------------------------- statements

  /** Emits a statement body (block contents directly, or a single statement). */
  emitBody(s: Stmt): void {
    if (s.kind === 'block') {
      for (const st of s.body) this.emitStmt(st);
    } else {
      this.emitStmt(s);
    }
  }

  incCbNest(): void {
    const cb = this.cbStack[this.cbStack.length - 1];
    if (cb) cb.nest++;
  }

  decCbNest(): void {
    const cb = this.cbStack[this.cbStack.length - 1];
    if (cb) cb.nest--;
  }

  withNarrow<T>(decl: Decl, name: string, fn: () => T): T {
    const prev = this.narrowVars.get(decl.id);
    this.narrowVars.set(decl.id, name);
    try {
      return fn();
    } finally {
      if (prev === undefined) this.narrowVars.delete(decl.id);
      else this.narrowVars.set(decl.id, prev);
    }
  }

  emitStmt(s: Stmt): void {
    switch (s.kind) {
      case 'let':
        this.emitLetStmt(s);
        return;
      case 'expr':
        this.emitExprStatement(s.expr);
        return;
      case 'block':
        for (const st of s.body) this.emitStmt(st);
        return;
      case 'if':
        this.emitIf(s, 'if');
        return;
      case 'switch':
        this.emitSwitch(s);
        return;
      case 'dowhile': {
        const flag = this.fresh('dw');
        this.line(`let ${flag}: bool = true`);
        this.incCbNest();
        this.line(`while (${flag} || ${this.expr(s.test)}) {`);
        this.indent++;
        this.line(`${flag} = false`);
        this.loops.push({ kind: 'while' });
        this.emitBody(s.body);
        this.loops.pop();
        this.indent--;
        this.line('}');
        this.decCbNest();
        return;
      }
      case 'throw':
        this.line(`fail BsThrow { msg: ${this.expr(s.value)} }`);
        return;
      case 'try': {
        const canThrow = stmtsCanThrow(s.body, this.effects.throwFns);
        if (!canThrow) {
          for (const st of s.body) this.emitStmt(st);
          return;
        }
        this.line('try {');
        this.indent++;
        for (const st of s.body) this.emitStmt(st);
        this.indent--;
        this.line('} catch {');
        this.indent++;
        if (s.catchDecl) {
          this.line('BsThrow { msg } => {');
          this.indent++;
          this.line(`let ${s.catchDecl.blood}: str = msg`);
          for (const st of s.catchBody) this.emitStmt(st);
          this.indent--;
          this.line('}');
        } else {
          this.line('BsThrow { msg: _ } => {');
          this.indent++;
          for (const st of s.catchBody) this.emitStmt(st);
          this.indent--;
          this.line('}');
        }
        this.indent--;
        this.line('}');
        return;
      }
      case 'while':
        this.incCbNest();
        this.line(`while ${this.expr(s.test)} {`);
        this.indent++;
        this.loops.push({ kind: 'while' });
        this.emitBody(s.body);
        this.loops.pop();
        this.indent--;
        this.line('}');
        this.decCbNest();
        return;
      case 'for':
        this.emitFor(s);
        return;
      case 'forof': {
        const decl = s.decl as Decl;
        this.incCbNest();
        this.line(`for ${decl.blood} in ${this.expr(s.iterable)} {`);
        this.indent++;
        this.loops.push({ kind: 'forof' });
        this.emitBody(s.body);
        this.loops.pop();
        this.indent--;
        this.line('}');
        this.decCbNest();
        return;
      }
      case 'return':
        this.emitReturn(s);
        return;
      case 'break':
        this.line('break');
        return;
      case 'continue': {
        const loop = this.loops[this.loops.length - 1];
        if (loop && loop.kind === 'for' && loop.updateCode) this.line(loop.updateCode);
        this.line('continue');
        return;
      }
      case 'func':
        throw new Error('internal: function statement reached emitStmt');
    }
  }

  emitReturn(s: Stmt & { kind: 'return' }): void {
    const cb = this.cbStack[this.cbStack.length - 1];
    if (cb) {
      if (cb.nest > 0) {
        this.fail(s, 'return inside a loop or switch within an arrow callback is not supported on the Blood backend yet; restructure the callback or run with --backend js');
      }
      if (s.value) {
        if (cb.retType.kind === 'void') {
          this.fail(s, 'return with a value in a void arrow callback is not supported');
        }
        this.line(`${cb.retVar} = ${this.coerce(cb.retType, s.value)}`);
      }
      this.line('break');
      return;
    }
    if (!s.value) {
      this.line('return');
      return;
    }
    const ret = this.curFnReturn;
    const code = ret && ret.kind === 'optional' ? this.coerce(ret, s.value) : this.expr(s.value);
    this.line(`return ${code}`);
  }

  emitSwitch(s: Stmt & { kind: 'switch' }): void {
    const discT = s.disc.ty as Type;
    const sw = this.fresh('sw');
    this.line(`let ${sw}: ${this.bloodType(discT)} = ${this.expr(s.disc)}`);
    this.line('while true {');
    this.indent++;
    this.loops.push({ kind: 'switch' });
    this.incCbNest();
    const tests = s.cases.filter((c) => c.test !== null);
    const def = s.cases.find((c) => c.test === null);
    let opened = 0;
    tests.forEach((c, idx) => {
      const lhs = this.copy(discT, sw);
      this.line(`${idx === 0 ? 'if' : '} else if'} ${lhs} == ${this.expr(c.test as Expr)} {`);
      this.indent++;
      for (const st of c.body) this.emitStmt(st);
      this.indent--;
      opened++;
    });
    if (def) {
      if (tests.length > 0) this.line('} else {');
      else this.line('if true {');
      this.indent++;
      for (const st of def.body) this.emitStmt(st);
      this.indent--;
      opened++;
    } else if (tests.length === 0) {
      this.line('if true {');
      this.indent++;
      this.indent--;
      opened++;
    }
    if (opened > 0) this.line('}');
    const hasDefault = s.cases.some((c) => c.test === null);
    const terminates = hasDefault && s.cases.every((c) => blockTerminates(c.body));
    if (!terminates) this.line('break');
    this.decCbNest();
    this.loops.pop();
    this.indent--;
    this.line('}');
  }

  emitLetStmt(s: Stmt & { kind: 'let' }): void {
    const decl = s.decl as Decl;
    const init = s.init ? this.coerce(decl.type, s.init) : this.defaultFor(decl.type);
    this.line(`let ${decl.blood}: ${this.bloodType(decl.type)} = ${init}`);
  }

  emitIf(s: Stmt & { kind: 'if' }, keyword: string): void {
    let cond: string;
    let consDecl: Decl | undefined;
    let consName: string | undefined;
    if (s.narrowCons) {
      consDecl = s.narrowCons;
      consName = this.fresh('n');
      cond = `${s.narrowCons.blood} is .Some(${consName})`;
    } else if (s.narrowAlt) {
      cond = `${s.narrowAlt.blood}.is_none()`;
    } else {
      cond = this.expr(s.test);
    }
    this.line(`${keyword} ${cond} {`);
    this.indent++;
    if (consDecl && consName) {
      this.withNarrow(consDecl, consName, () => this.emitBody(s.consequent));
    } else {
      this.emitBody(s.consequent);
    }
    this.indent--;
    if (!s.alternate) {
      this.line('}');
      return;
    }
    if (s.alternate.kind === 'if' && !s.narrowAlt) {
      this.emitIf(s.alternate, '} else if');
      return;
    }
    this.line('} else {');
    this.indent++;
    if (s.narrowAlt) {
      const nm = this.fresh('n');
      const altDecl = s.narrowAlt;
      this.line(`if ${altDecl.blood} is .Some(${nm}) {`);
      this.indent++;
      this.withNarrow(altDecl, nm, () => this.emitBody(s.alternate as Stmt));
      this.indent--;
      this.line('}');
    } else {
      this.emitBody(s.alternate);
    }
    this.indent--;
    this.line('}');
  }

  emitFor(s: Stmt & { kind: 'for' }): void {
    if (s.init) {
      if (s.init.kind === 'let') this.emitLetStmt(s.init);
      else this.emitExprStatement(s.init.expr);
    }
    const test = s.test ? this.expr(s.test) : 'true';
    const updateCode = s.update ? this.exprEffect(s.update) : undefined;
    this.incCbNest();
    this.line(`while ${test} {`);
    this.indent++;
    this.loops.push({ kind: 'for', updateCode });
    this.emitBody(s.body);
    this.loops.pop();
    if (updateCode) this.line(updateCode);
    this.indent--;
    this.line('}');
    this.decCbNest();
  }

  emitExprStatement(e: Expr): void {
    this.line(this.exprEffect(e));
  }

  /** Emits an assignment, update, or ordinary expression used in statement position. */
  exprEffect(e: Expr): string {
    if (e.kind === 'assign') return this.assignCode(e);
    if (e.kind === 'update') return this.updateCode(e);
    return this.expr(e);
  }

  // ------------------------------------------------------------- lvalues

  /** Emits an expression as a place when possible (no value-copy clone), else as a value. */
  receiver(e: Expr): string {
    if (e.kind === 'ident' || e.kind === 'member' || e.kind === 'index') return this.place(e);
    return this.expr(e);
  }

  mathCall(e: Expr & { kind: 'call' }): string {
    const A = e.args.map((a) => this.expr(a));
    switch (e.webProp) {
      case 'abs':
        return (e.ty as Type).kind === 'float' ? `std.f64.abs(${A[0]})` : `std.i64.abs(${A[0]})`;
      case 'min':
        return `std.num.min(${A[0]}, ${A[1]})`;
      case 'max':
        return `std.num.max(${A[0]}, ${A[1]})`;
      case 'sqrt':
        return `std.f64.sqrt(${A[0]})`;
      case 'floor':
        return `std.f64.floor(${A[0]})`;
      case 'ceil':
        return `std.f64.ceil(${A[0]})`;
      case 'round':
        return `std.f64.round(${A[0]})`;
      case 'pow':
        return `std.f64.pow(${A[0]}, ${A[1]})`;
      case 'sin':
        return `std.f64.sin(${A[0]})`;
      case 'cos':
        return `std.f64.cos(${A[0]})`;
      case 'tan':
        return `std.f64.tan(${A[0]})`;
      case 'trunc':
        return `std.f64.trunc(${A[0]})`;
      case 'random':
        this.useLib();
        return 'bs_math_random()';
      default:
        throw new Error(`internal: unknown Math call '${e.webProp}'`);
    }
  }

  stringMethod(e: Expr & { kind: 'call' }): string {
    const recvExpr = e.callee.kind === 'member' ? e.callee.object : e.callee;
    const r = this.receiver(recvExpr);
    const owned = this.expr(recvExpr);
    const a = e.args.map((x) => this.expr(x));
    switch (e.webProp) {
      case 'trim':
        return `${r}.trim()`;
      case 'trimStart':
        return `std.text.trim_start(${owned})`;
      case 'trimEnd':
        return `std.text.trim_end(${owned})`;
      case 'startsWith':
        return `${r}.starts_with(${a[0]})`;
      case 'endsWith':
        return `${r}.ends_with(${a[0]})`;
      case 'contains':
        return `${r}.contains(${a[0]})`;
      case 'indexOf':
        return `(try { let _idx = ${r}.find(${a[0]})?; _idx.to_i64() } catch { NotFound { .. } => 0i64 - 1i64 })`;
      case 'replace':
        return `${r}.replace(${a[0]}, ${a[1]})`;
      case 'split':
        return `${r}.split(${a[0]})`;
      case 'slice':
        this.useLib();
        return `bs_str_slice(${owned}, ${a[0]}, ${a[1] ?? '9223372036854775807i64'})`;
      case 'charAt':
        this.useLib();
        return `bs_str_char_at(${owned}, ${a[0]})`;
      case 'repeat':
        this.useLib();
        return `bs_str_repeat(${owned}, ${a[0]})`;
      case 'padStart':
        this.useLib();
        return `bs_str_pad(${owned}, ${a[0]}, ${a[1]}, true)`;
      case 'padEnd':
        this.useLib();
        return `bs_str_pad(${owned}, ${a[0]}, ${a[1]}, false)`;
      case 'toUpperCase':
        this.useLib();
        return `bs_str_upper(${owned})`;
      case 'toLowerCase':
        this.useLib();
        return `bs_str_lower(${owned})`;
      default:
        throw new Error(`internal: unknown string method '${e.webProp}'`);
    }
  }

  place(e: Expr): string {
    switch (e.kind) {
      case 'ident': {
        const decl = e.decl as Decl;
        const narrowed = this.narrowVars.get(decl.id);
        if (narrowed) return narrowed;
        return decl.blood;
      }
      case 'member':
        return `${this.place(e.object)}.${fieldBlood(e.property)}`;
      case 'index':
        return `${this.place(e.object)}[(${this.expr(e.index)}).to_u64()]`;
      default:
        throw new Error(`internal: invalid place expression ${e.kind}`);
    }
  }

  assignCode(e: Expr & { kind: 'assign' }): string {
    const lhs = this.place(e.target);
    const op: AssignOp = e.op;
    const tt = e.target.ty as Type;
    if (op === '=') return `${lhs} = ${this.coerce(tt, e.value)}`;
    if (op === '+=' && tt.kind === 'string') {
      const valueCode = (e.value.ty as Type).kind === 'string' ? this.expr(e.value) : `"${this.interpPart(e.value)}"`;
      return `${lhs} = std.text.concat(${lhs}, ${valueCode})`;
    }
    return `${lhs} ${op} ${this.expr(e.value)}`;
  }

  updateCode(e: Expr & { kind: 'update' }): string {
    const lhs = this.place(e.target);
    const tt = e.target.ty as Type;
    const step = tt.kind === 'float' ? '1.0f64' : '1i64';
    return e.op === '++' ? `${lhs} += ${step}` : `${lhs} -= ${step}`;
  }

  // ------------------------------------------------------------- callbacks inlined

  /** Captures lines emitted by fn into a Blood block-expression string whose final expression is emitted by fn. */
  block(fn: () => void): string {
    const savedLines = this.lines;
    const savedIndent = this.indent;
    const buf: string[] = [];
    this.lines = buf;
    this.indent = 1;
    try {
      fn();
    } finally {
      this.lines = savedLines;
      this.indent = savedIndent;
    }
    const closeIndent = '    '.repeat(savedIndent);
    return `{\n${buf.join('\n')}\n${closeIndent}}`;
  }

  callbackArrow(e: Expr, what: string): Expr & { kind: 'arrow' } {
    if (e.kind === 'arrow') return e;
    this.fail(e, `${what} needs an inline arrow callback on the Blood backend yet; function-typed values are not supported (run with --backend js)`);
  }

  /** Emits statements that bind arrow params and run the arrow, storing its result in resultVar. */
  emitArrowCall(
    arrow: Expr & { kind: 'arrow' },
    bindings: { type: Type; value: string }[],
    retType: Type | undefined,
    resultVar: string,
  ): void {
    if (arrow.exprBody) {
      arrow.params.forEach((p, i) => {
        const d = p.decl as Decl;
        const b = bindings[i];
        this.line(`let ${d.blood}: ${this.bloodType(d.type)} = ${b.value}`);
      });
      if (retType && retType.kind !== 'void') {
        this.line(`${resultVar} = ${this.coerce(retType, arrow.exprBody)}`);
      } else {
        this.line(this.exprEffect(arrow.exprBody));
      }
      return;
    }
    const cbRet = retType ?? primType('void');
    this.cbStack.push({ retVar: resultVar, retType: cbRet, nest: 0 });
    this.line('while true {');
    this.indent++;
    arrow.params.forEach((p, i) => {
      const d = p.decl as Decl;
      const b = bindings[i];
      this.line(`let ${d.blood}: ${this.bloodType(d.type)} = ${b.value}`);
    });
    for (const st of arrow.body) this.emitStmt(st);
    this.line('break');
    this.indent--;
    this.line('}');
    this.cbStack.pop();
  }

  // ------------------------------------------------------------- array methods

  arrayCall(e: Expr & { kind: 'call' }): string {
    const recvExpr = e.callee.kind === 'member' ? e.callee.object : e.callee;
    const recvT = recvExpr.ty as Type;
    if (recvT.kind !== 'array') throw new Error('internal: array method on non-array');
    const elem = recvT.elem;
    const A = e.args;
    const prop = e.webProp ?? '';
    switch (prop) {
      case 'pop':
        this.useLib();
        return `bs_vec_pop_opt(mut ${this.place(recvExpr)})`;
      case 'shift':
        this.useLib();
        return `bs_vec_shift_opt(mut ${this.place(recvExpr)})`;
      case 'unshift':
        this.useLib();
        return `bs_vec_unshift(mut ${this.place(recvExpr)}, ${this.coerce(elem, A[0])})`;
      case 'reverse':
        return `std.Vec.reverse(mut ${this.place(recvExpr)})`;
      case 'slice':
        this.useLib();
        return `bs_vec_slice(${this.expr(recvExpr)}, ${this.expr(A[0])}, ${A[1] ? this.expr(A[1]) : '9223372036854775807i64'})`;
      case 'concat':
        this.useLib();
        return `bs_vec_concat(${this.expr(recvExpr)}, ${this.expr(A[0])})`;
      case 'indexOf':
        this.useLib();
        return `bs_vec_index_of(${this.expr(recvExpr)}, ${this.expr(A[0])})`;
      case 'includes':
        this.useLib();
        return `(bs_vec_index_of(${this.expr(recvExpr)}, ${this.expr(A[0])}) >= 0i64)`;
      case 'map': {
        const arrow = this.callbackArrow(A[0], "'map'");
        const outT = e.ty as Type & { kind: 'array' };
        const outElem = outT.elem;
        const retType = (arrow.ty as Type & { kind: 'function' }).ret;
        return this.block(() => {
          const recv = this.fresh('ar');
          const out = this.fresh('ao');
          const i = this.fresh('ai');
          const el = this.fresh('ael');
          const ret = this.fresh('aret');
          this.line(`let ${recv}: ${this.bloodType(recvT)} = ${this.expr(recvExpr)}`);
          this.line(`let ${out}: ${this.bloodType(outT)} = Vec.new<${this.bloodType(outElem)}>()`);
          this.line(`let ${i}: u64 = 0u64`);
          this.line(`while ${i} < ${recv}.len() {`);
          this.indent++;
          this.line(`let ${el}: ${this.bloodType(elem)} = ${this.copy(elem, `${recv}[${i}]`)}`);
          this.line(`let ${ret}: ${this.bloodType(retType)} = ${this.defaultFor(retType)}`);
          this.emitArrowCall(arrow, [{ type: elem, value: this.copy(elem, el) }], retType, ret);
          this.line(`${out}.push(${ret})`);
          this.line(`${i} += 1u64`);
          this.indent--;
          this.line('}');
          this.line(out);
        });
      }
      case 'filter': {
        const arrow = this.callbackArrow(A[0], "'filter'");
        return this.block(() => {
          const recv = this.fresh('ar');
          const out = this.fresh('ao');
          const i = this.fresh('ai');
          const el = this.fresh('ael');
          const ret = this.fresh('ab');
          this.line(`let ${recv}: ${this.bloodType(recvT)} = ${this.expr(recvExpr)}`);
          this.line(`let ${out}: ${this.bloodType(recvT)} = Vec.new<${this.bloodType(elem)}>()`);
          this.line(`let ${i}: u64 = 0u64`);
          this.line(`while ${i} < ${recv}.len() {`);
          this.indent++;
          this.line(`let ${el}: ${this.bloodType(elem)} = ${this.copy(elem, `${recv}[${i}]`)}`);
          this.line(`let ${ret}: bool = false`);
          this.emitArrowCall(arrow, [{ type: elem, value: this.copy(elem, el) }], primType('boolean'), ret);
          this.line(`if ${ret} { ${out}.push(${this.copy(elem, el)}) }`);
          this.line(`${i} += 1u64`);
          this.indent--;
          this.line('}');
          this.line(out);
        });
      }
      case 'forEach': {
        const arrow = this.callbackArrow(A[0], "'forEach'");
        return this.block(() => {
          const recv = this.fresh('ar');
          const i = this.fresh('ai');
          const el = this.fresh('ael');
          this.line(`let ${recv}: ${this.bloodType(recvT)} = ${this.expr(recvExpr)}`);
          this.line(`let ${i}: u64 = 0u64`);
          this.line(`while ${i} < ${recv}.len() {`);
          this.indent++;
          this.line(`let ${el}: ${this.bloodType(elem)} = ${this.copy(elem, `${recv}[${i}]`)}`);
          this.emitArrowCall(arrow, [{ type: elem, value: this.copy(elem, el) }], undefined, '');
          this.line(`${i} += 1u64`);
          this.indent--;
          this.line('}');
          this.line('()');
        });
      }
      case 'some':
      case 'every': {
        const isSome = prop === 'some';
        const arrow = this.callbackArrow(A[0], `'${prop}'`);
        return this.block(() => {
          const recv = this.fresh('ar');
          const i = this.fresh('ai');
          const el = this.fresh('ael');
          const ret = this.fresh('ab');
          const res = this.fresh('ares');
          this.line(`let ${recv}: ${this.bloodType(recvT)} = ${this.expr(recvExpr)}`);
          this.line(`let ${res}: bool = ${isSome ? 'false' : 'true'}`);
          this.line(`let ${i}: u64 = 0u64`);
          this.line(`while ${i} < ${recv}.len() && ${isSome ? `!${res}` : res} {`);
          this.indent++;
          this.line(`let ${el}: ${this.bloodType(elem)} = ${this.copy(elem, `${recv}[${i}]`)}`);
          this.line(`let ${ret}: bool = false`);
          this.emitArrowCall(arrow, [{ type: elem, value: this.copy(elem, el) }], primType('boolean'), ret);
          this.line(`if ${isSome ? ret : `!${ret}`} { ${res} = ${isSome ? 'true' : 'false'} }`);
          this.line(`${i} += 1u64`);
          this.indent--;
          this.line('}');
          this.line(res);
        });
      }
      case 'find': {
        const arrow = this.callbackArrow(A[0], "'find'");
        return this.block(() => {
          const recv = this.fresh('ar');
          const i = this.fresh('ai');
          const el = this.fresh('ael');
          const ret = this.fresh('ab');
          const has = this.fresh('ahas');
          const val = this.fresh('aval');
          const out = this.fresh('aout');
          this.line(`let ${recv}: ${this.bloodType(recvT)} = ${this.expr(recvExpr)}`);
          this.line(`let ${has}: bool = false`);
          this.line(`let ${val}: ${this.bloodType(elem)} = ${this.defaultFor(elem)}`);
          this.line(`let ${i}: u64 = 0u64`);
          this.line(`while ${i} < ${recv}.len() && !${has} {`);
          this.indent++;
          this.line(`let ${el}: ${this.bloodType(elem)} = ${this.copy(elem, `${recv}[${i}]`)}`);
          this.line(`let ${ret}: bool = false`);
          this.emitArrowCall(arrow, [{ type: elem, value: this.copy(elem, el) }], primType('boolean'), ret);
          this.line(`if ${ret} { ${val} = ${this.copy(elem, el)}; ${has} = true }`);
          this.line(`${i} += 1u64`);
          this.indent--;
          this.line('}');
          this.line(`let ${out}: Option<${this.bloodType(elem)}> = if ${has} { .Some(${val}) } else { .None }`);
          this.line(out);
        });
      }
      case 'findIndex': {
        const arrow = this.callbackArrow(A[0], "'findIndex'");
        return this.block(() => {
          const recv = this.fresh('ar');
          const i = this.fresh('ai');
          const el = this.fresh('ael');
          const ret = this.fresh('ab');
          const idx = this.fresh('aidx');
          this.line(`let ${recv}: ${this.bloodType(recvT)} = ${this.expr(recvExpr)}`);
          this.line(`let ${idx}: i64 = 0i64 - 1i64`);
          this.line(`let ${i}: u64 = 0u64`);
          this.line(`while ${i} < ${recv}.len() && ${idx} < 0i64 {`);
          this.indent++;
          this.line(`let ${el}: ${this.bloodType(elem)} = ${this.copy(elem, `${recv}[${i}]`)}`);
          this.line(`let ${ret}: bool = false`);
          this.emitArrowCall(arrow, [{ type: elem, value: this.copy(elem, el) }], primType('boolean'), ret);
          this.line(`if ${ret} { ${idx} = ${i}.to_i64() }`);
          this.line(`${i} += 1u64`);
          this.indent--;
          this.line('}');
          this.line(idx);
        });
      }
      case 'reduce': {
        const arrow = this.callbackArrow(A[0], "'reduce'");
        const initT = e.ty as Type;
        return this.block(() => {
          const recv = this.fresh('ar');
          const acc = this.fresh('aacc');
          const i = this.fresh('ai');
          const el = this.fresh('ael');
          const ret = this.fresh('aret');
          this.line(`let ${acc}: ${this.bloodType(initT)} = ${this.expr(A[1])}`);
          this.line(`let ${recv}: ${this.bloodType(recvT)} = ${this.expr(recvExpr)}`);
          this.line(`let ${i}: u64 = 0u64`);
          this.line(`while ${i} < ${recv}.len() {`);
          this.indent++;
          this.line(`let ${el}: ${this.bloodType(elem)} = ${this.copy(elem, `${recv}[${i}]`)}`);
          this.line(`let ${ret}: ${this.bloodType(initT)} = ${this.defaultFor(initT)}`);
          this.emitArrowCall(
            arrow,
            [
              { type: initT, value: this.copy(initT, acc) },
              { type: elem, value: this.copy(elem, el) },
            ],
            initT,
            ret,
          );
          this.line(`${acc} = ${ret}`);
          this.line(`${i} += 1u64`);
          this.indent--;
          this.line('}');
          this.line(acc);
        });
      }
      case 'sort': {
        const place = this.place(recvExpr);
        if (A.length === 0) return `std.Vec.sort(mut ${place})`;
        const arrow = this.callbackArrow(A[0], "'sort'");
        return this.block(() => {
          const n = this.fresh('an');
          const i = this.fresh('ai');
          const j = this.fresh('aj');
          const key = this.fresh('akey');
          const go = this.fresh('ago');
          const cmp = this.fresh('acmp');
          this.line(`let ${n}: i64 = ${place}.len().to_i64()`);
          this.line(`let ${i}: i64 = 1i64`);
          this.line(`while ${i} < ${n} {`);
          this.indent++;
          this.line(`let ${key}: ${this.bloodType(elem)} = ${this.copy(elem, `${place}[${i}.to_u64()]`)}`);
          this.line(`let ${j}: i64 = ${i} - 1i64`);
          this.line(`let ${go}: bool = true`);
          this.line(`while ${j} >= 0i64 && ${go} {`);
          this.indent++;
          this.line(`let ${cmp}: i64 = 0i64`);
          this.emitArrowCall(
            arrow,
            [
              { type: elem, value: this.copy(elem, `${place}[${j}.to_u64()]`) },
              { type: elem, value: this.copy(elem, key) },
            ],
            primType('number'),
            cmp,
          );
          this.line(`if ${cmp} > 0i64 {`);
          this.indent++;
          this.line(`${place}[(${j} + 1i64).to_u64()] = ${this.copy(elem, `${place}[${j}.to_u64()]`)}`);
          this.line(`${j} -= 1i64`);
          this.indent--;
          this.line('} else {');
          this.indent++;
          this.line(`${go} = false`);
          this.indent--;
          this.line('}');
          this.indent--;
          this.line('}');
          this.line(`${place}[(${j} + 1i64).to_u64()] = ${key}`);
          this.line(`${i} += 1i64`);
          this.indent--;
          this.line('}');
          this.line('()');
        });
      }
      default:
        throw new Error(`internal: unknown array method '${prop}'`);
    }
  }

  // ------------------------------------------------------------- Map / Set

  mapSetCall(e: Expr & { kind: 'call' }): string {
    const prop = e.webProp ?? '';
    const A = e.args;
    if (prop === 'new') {
      const t = e.ty as Type;
      if (t.kind === 'map') return `Map.new<${this.bloodType(t.key)}, ${this.bloodType(t.value)}>()`;
      if (t.kind === 'set') return `Set.new<${this.bloodType(t.elem)}>()`;
      throw new Error('internal: mapNew/setNew without map/set type');
    }
    const recvExpr = e.callee.kind === 'member' ? e.callee.object : e.callee;
    const recvT = recvExpr.ty as Type;
    if (e.builtin === 'map' && recvT.kind === 'map') {
      switch (prop) {
        case 'get':
          return `std.Map.lookup(${this.receiver(recvExpr)}, ${this.expr(A[0])})`;
        case 'has':
          return `std.Map.contains(${this.receiver(recvExpr)}, ${this.expr(A[0])})`;
        case 'set':
          return `std.Map.insert(mut ${this.place(recvExpr)}, ${this.expr(A[0])}, ${this.coerce(recvT.value, A[1])})`;
        case 'delete':
          return `std.Option.is_some(std.Map.remove(mut ${this.place(recvExpr)}, ${this.expr(A[0])}))`;
        case 'clear':
          return `std.Map.clear(mut ${this.place(recvExpr)})`;
        case 'keys':
          this.useLib();
          return `bs_map_keys(${this.receiver(recvExpr)})`;
        case 'values':
          this.useLib();
          return `bs_map_values(${this.receiver(recvExpr)})`;
        default:
          throw new Error(`internal: unknown Map method '${prop}'`);
      }
    }
    switch (prop) {
      case 'add':
        return `std.Set.insert(mut ${this.place(recvExpr)}, ${this.expr(A[0])})`;
      case 'has':
        return `std.Set.contains(${this.receiver(recvExpr)}, ${this.expr(A[0])})`;
      case 'delete':
        return `std.Set.remove(mut ${this.place(recvExpr)}, ${this.expr(A[0])})`;
      case 'clear':
        return `std.Set.clear(mut ${this.place(recvExpr)})`;
      case 'values':
        this.useLib();
        return `bs_set_values(${this.receiver(recvExpr)})`;
      default:
        throw new Error(`internal: unknown Set method '${prop}'`);
    }
  }

  // ------------------------------------------------------------- JSON

  stringifyExpr(arg: Expr): string {
    const t = arg.ty as Type;
    switch (t.kind) {
      case 'number':
        return `"\${${this.expr(arg)}}"`;
      case 'float':
        this.useLib();
        return `"\${bs_f64_text(${this.expr(arg)})}"`;
      case 'string':
        this.needJsonString = true;
        return `bsw_json_string(${this.expr(arg)})`;
      case 'boolean':
        return `(if ${this.expr(arg)} { "true" } else { "false" })`;
      case 'null':
        return '"null"';
      case 'json':
        this.useLib();
        return `bs_json_to_text(${this.expr(arg)})`;
      case 'array':
      case 'object':
      case 'optional':
        this.useLib();
        this.needJsonString = true;
        return this.jsonEncoders.expr(t, this.expr(arg));
      default:
        throw new Error(`internal: JSON.stringify cannot serialize ${t.kind}`);
    }
  }

  jsonCall(e: Expr & { kind: 'call' }): string {
    const A = e.args;
    switch (e.webProp) {
      case 'parse':
        this.useLib();
        return `bs_json_parse(${this.expr(A[0])})`;
      case 'stringify':
        return this.stringifyExpr(A[0]);
      case 'jsonText':
        this.useLib();
        return `bs_json_text(${this.expr(A[0])})`;
      case 'jsonNumber':
        this.useLib();
        return `bs_json_num(${this.expr(A[0])})`;
      case 'jsonBool':
        this.useLib();
        return `bs_json_bool(${this.expr(A[0])})`;
      case 'jsonLength':
        this.useLib();
        return `bs_json_len(${this.expr(A[0])})`;
      case 'jsonAt':
        this.useLib();
        return `bs_json_at(${this.expr(A[0])}, ${this.expr(A[1])})`;
      case 'jsonField':
        this.useLib();
        return `bs_json_field(${this.expr(A[0])}, ${this.expr(A[1])})`;
      case 'jsonHas':
        this.useLib();
        return `bs_json_has(${this.expr(A[0])}, ${this.expr(A[1])})`;
      case 'jsonKeys':
        this.useLib();
        return `bs_json_keys(${this.expr(A[0])})`;
      case 'jsonIsNull':
        this.useLib();
        return `bs_json_is_null(${this.expr(A[0])})`;
      default:
        throw new Error(`internal: unknown JSON call '${e.webProp}'`);
    }
  }

  // ------------------------------------------------------------- expressions

  expr(e: Expr): string {
    switch (e.kind) {
      case 'number':
        return `${normalizeInt(e.value)}i64`;
      case 'float':
        return `${e.value}f64`;
      case 'string':
        return bloodString(e.value);
      case 'boolean':
        return e.value ? 'true' : 'false';
      case 'null':
        return '.None';
      case 'template': {
        let out = '"';
        for (const p of e.parts) {
          if (typeof p === 'string') out += escapeStringBody(p);
          else out += this.interpPart(p);
        }
        return out + '"';
      }
      case 'ident': {
        const decl = e.decl as Decl;
        const narrowed = this.narrowVars.get(decl.id);
        if (narrowed) {
          const t = e.ty ?? decl.type;
          return isScalar(t) ? narrowed : `${narrowed}.clone()`;
        }
        return isScalar(decl.type) ? decl.blood : `${decl.blood}.clone()`;
      }
      case 'arrow':
        return this.fail(e, STORED_FN_MESSAGE);
      case 'await':
        return this.fail(e, "'await' is only available in web mode (JavaScript backend)");
      case 'unary': {
        const inner = this.expr(e.expr);
        if (e.op === '!') return `(!${inner})`;
        if (e.op === '+') return `(${inner})`;
        return (e.ty as Type).kind === 'float' ? `(0.0f64 - ${inner})` : `(0i64 - ${inner})`;
      }
      case 'binary': {
        if (e.op === '??') {
          const left = this.expr(e.left);
          const right = this.expr(e.right);
          if ((e.ty as Type).kind === 'optional') {
            const tmp = this.fresh('opt');
            return `({\n    let ${tmp}: ${this.bloodType(e.ty as Type)} = ${left}\n    if ${tmp}.is_none() {\n        ${tmp} = ${right}\n    }\n    ${tmp}\n})`;
          }
          return `(${left} ?? ${right})`;
        }
        if ((e.op === '==' || e.op === '!=') && (e.left.kind === 'null' || e.right.kind === 'null')) {
          const opt = e.left.kind === 'null' ? e.right : e.left;
          return `${this.expr(opt)}${e.op === '==' ? '.is_none()' : '.is_some()'}`;
        }
        const left = this.expr(e.left);
        const right = this.expr(e.right);
        if (e.op === '+' && (e.ty as Type).kind === 'string') {
          const l = (e.left.ty as Type).kind === 'string' ? left : `"${this.interpPart(e.left, left)}"`;
          const r = (e.right.ty as Type).kind === 'string' ? right : `"${this.interpPart(e.right, right)}"`;
          return `std.text.concat(${l}, ${r})`;
        }
        return `(${left} ${e.op} ${right})`;
      }
      case 'logical':
        return `(${this.expr(e.left)} ${e.op} ${this.expr(e.right)})`;
      case 'cond': {
        const rt = e.ty as Type;
        if (rt.kind === 'optional') {
          return `(if ${this.expr(e.test)} { ${this.coerce(rt, e.consequent)} } else { ${this.coerce(rt, e.alternate)} })`;
        }
        return `(if ${this.expr(e.test)} { ${this.expr(e.consequent)} } else { ${this.expr(e.alternate)} })`;
      }
      case 'call': {
        if (e.builtin === 'console.log') {
          if (e.args.length === 0) return 'std.sys.Stdio.write_out("\\n")?';
          const parts = e.args.map((a) => this.interpPart(a)).join(' ');
          return `std.sys.Stdio.write_out("${parts}\\n")?`;
        }
        if (e.builtin === 'array.push') {
          const recv = e.callee.kind === 'member' ? e.callee.object : e.callee;
          const recvT = recv.ty as Type & { kind: 'array' };
          return `${this.place(recv)}.push(${this.coerce(recvT.elem, e.args[0])})`;
        }
        if (e.builtin === 'array.join') {
          const recv = e.callee.kind === 'member' ? e.callee.object : e.callee;
          const recvT = recv.ty as Type & { kind: 'array' };
          const sep = this.expr(e.args[0]);
          if (recvT.elem.kind === 'string') return `std.text.join(${this.receiver(recv)}, ${sep})`;
          this.useLib();
          const helper = recvT.elem.kind === 'number' ? 'bs_join_i64' : recvT.elem.kind === 'float' ? 'bs_join_f64' : 'bs_join_bool';
          return `${helper}(${this.expr(recv)}, ${sep})`;
        }
        if (e.builtin === 'array') return this.arrayCall(e);
        if (e.builtin === 'map' || e.builtin === 'set') return this.mapSetCall(e);
        if (e.builtin === 'string') return this.stringMethod(e);
        if (e.builtin === 'math') return this.mathCall(e);
        if (e.builtin === 'json') return this.jsonCall(e);
        if (e.builtin === 'test') return this.testCall(e);
        if (e.builtin === 'global') {
          if (e.webProp === 'nowMs') {
            this.useLib();
            return 'bs_now_ms()';
          }
          const a = this.expr(e.args[0]);
          if (e.webProp === 'jsonString') {
            this.needJsonString = true;
            return `bsw_json_string(${a})`;
          }
          if (e.webProp === 'dateText') {
            this.useLib();
            return `bs_date_text(${a})`;
          }
          return e.webProp === 'parseInt'
            ? `(std.num.parse_i64(${a}.trim()) ?? 0i64)`
            : `(std.num.parse_f64(${a}.trim()) ?? 0.0f64)`;
        }
        const fn = e.fn;
        if (!fn) {
          return this.fail(e, STORED_FN_MESSAGE);
        }
        const args = e.args.map((a, i) => {
          const p = fn.params[i];
          return p ? this.coerce(p.type, a) : this.expr(a);
        });
        const q = this.effects.throwFns.has(fn.name) || fn.usesStdio ? '?' : '';
        return `${fn.blood}(${args.join(', ')})${q}`;
      }
      case 'member': {
        const ot = e.object.ty as Type;
        if ((ot.kind === 'array' || ot.kind === 'string') && e.property === 'length') {
          return `${this.receiver(e.object)}.len().to_i64()`;
        }
        if (ot.kind === 'map') {
          return `std.Map.len(${this.receiver(e.object)}).to_i64()`;
        }
        if (ot.kind === 'set') {
          return `std.Set.len(${this.receiver(e.object)}).to_i64()`;
        }
        const access = `${this.receiver(e.object)}.${fieldBlood(e.property)}`;
        return isScalar(e.ty as Type) ? access : `(${access}).clone()`;
      }
      case 'index': {
        const access = `${this.receiver(e.object)}[(${this.expr(e.index)}).to_u64()]`;
        return isScalar(e.ty as Type) ? access : `(${access}).clone()`;
      }
      case 'array': {
        const t = e.ty as Type;
        if (e.elements.length === 0 && t.kind === 'array') {
          return `Vec.new<${this.bloodType(t.elem)}>()`;
        }
        if (t.kind !== 'array') throw new Error('internal: array literal without array type');
        return `[${e.elements.map((el) => this.coerce(t.elem, el)).join(', ')}]`;
      }
      case 'object': {
        const obj = e.obj as ObjectInfo;
        const byName = new Map<string, Expr>();
        for (const f of e.fields) byName.set(f.name, f.value);
        const parts = obj.fields.map((f) => `${fieldBlood(f.name)}: ${this.expr(byName.get(f.name) as Expr)}`);
        return `${obj.name} { ${parts.join(', ')} }`;
      }
      case 'assign':
      case 'update':
        throw new Error(`internal: ${e.kind} expression used as a value (${typeToString(e.ty as Type)})`);
    }
  }
}

function normalizeInt(value: string): string {
  const stripped = value.replace(/^0+(?=\d)/, '');
  return stripped.length === 0 ? '0' : stripped;
}

export function escapeStringBody(s: string): string {
  let out = '';
  for (const ch of s) {
    switch (ch) {
      case '\\':
        out += '\\\\';
        break;
      case '"':
        out += '\\"';
        break;
      case '\n':
        out += '\\n';
        break;
      case '\r':
        out += '\\r';
        break;
      case '\t':
        out += '\\t';
        break;
      case '$':
        out += '$$';
        break;
      default:
        out += ch;
        break;
    }
  }
  return out;
}

export function bloodString(s: string): string {
  return `"${escapeStringBody(s)}"`;
}
