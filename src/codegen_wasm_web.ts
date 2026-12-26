import type { Decl, Expr, FnInfo, ObjectInfo, Stmt, Type } from './ast.ts';
import { typeToString } from './ast.ts';
import type { CheckResult } from './checker.ts';
import { fieldBlood, mangle } from './checker.ts';
import { CompileError, type Diagnostic } from './diagnostics.ts';
import { JSON_STRING_HELPER } from './codegen.ts';

export interface WasmWebOutput {
  /** Blood source that builds to a WebAssembly module with DOM host imports. */
  blood: string;
  /** Exported handler wrapper names (bs_h_<name>) for every function passed to dom.on. */
  handlers: string[];
  /** Whether the module imports any host functions. */
  usesHost: boolean;
}

const HOST = 'needs { bs_script.Host }';
const BUF_SIZE = 4096;

/**
 * Generates Blood source for the WASM web backend:
 * - mutable top-level globals become fields of a flat @repr(C) BsState struct passed as `mut st: BsState`
 * - const top-level globals are inlined as constant expressions
 * - dom.* / console.log become calls to the imported `Host` extern service (JS glue implements them)
 * - dom.on handlers are exported as @export("bs_h_<name>") wrappers taking the state pointer
 */
export function generateWasmWeb(res: CheckResult): WasmWebOutput {
  const unsupported = findUnsupportedWasmWeb(res);
  if (unsupported.length > 0) throw new CompileError(unsupported);
  return new WasmWebGenerator(res).run();
}

/** DOM handle APIs of the JavaScript web backend (not available on the WASM web backend). */
const JS_ONLY_DOM = new Set([
  'find', 'findAll', 'create', 'append', 'remove', 'clear',
  'textOf', 'text', 'htmlOf', 'setHtmlOf', 'valueOf', 'setValueOf', 'checkedOf', 'setCheckedOf',
  'attrOf', 'setAttrOf', 'addClassOf', 'removeClassOf', 'toggleClassOf', 'hasClassOf', 'showOf', 'hideOf',
]);

/**
 * Phase 12 browser APIs (async/await, fetch, timers, storage, router, SSE/WebSocket, JSON values,
 * Event objects and Element handles) are implemented on the JavaScript web backend only.
 * Report clear diagnostics instead of letting Blood fail on generated source.
 */
function findUnsupportedWasmWeb(res: CheckResult): Diagnostic[] {
  const diags: Diagnostic[] = [];
  const seen = new Set<string>();
  const backendHint = 'use the JavaScript web backend (--backend js)';
  const add = (line: number, col: number, message: string): void => {
    const key = `${line}:${col}:${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    diags.push({ line, col, message });
  };
  const checkType = (t: Type, line: number, col: number, what: string): void => {
    switch (t.kind) {
      case 'promise':
        add(line, col, `${what} of type ${typeToString(t)} is not supported by the WASM web backend (async/await, fetch and Promise are JavaScript-backend features) — ${backendHint}`);
        checkType(t.elem, line, col, what);
        return;
      case 'event':
      case 'element':
      case 'json':
        add(line, col, `${what} of type ${typeToString(t)} is not supported by the WASM web backend — ${backendHint}`);
        return;
      case 'optional':
      case 'map':
      case 'set':
        add(line, col, `${what} of type ${typeToString(t)} is not supported by the WASM web backend (optionals, Map/Set and JSON values are JavaScript-backend features here) — ${backendHint}`);
        return;
      case 'function':
        add(line, col, `${what} has a function type, which is not supported by the WASM web backend (closures and function values are JavaScript-backend features) — ${backendHint}`);
        return;
      case 'null':
        return;
      case 'array':
        checkType(t.elem, line, col, what);
        return;
      case 'object':
        for (const f of t.fields) checkType(f.type, line, col, what);
        return;
      default:
        return;
    }
  };

  const NEW_ARRAY_METHODS = new Set(['pop', 'shift', 'unshift', 'slice', 'concat', 'reverse', 'indexOf', 'includes', 'map', 'filter', 'forEach', 'reduce', 'some', 'every', 'find', 'findIndex', 'sort']);
  const NEW_STRING_METHODS = new Set(['trimStart', 'trimEnd', 'slice', 'charAt', 'repeat', 'padStart', 'padEnd', 'toUpperCase', 'toLowerCase']);
  const NEW_MATH = new Set(['pow', 'sin', 'cos', 'tan', 'trunc', 'random']);

  for (const imp of res.imports) {
    add(imp.pos.line, imp.pos.col, `imports are not supported by the WASM web backend — ${backendHint}`);
  }
  for (const s of res.topStmts) {
    if (s.kind === 'let' && s.decl) checkType(s.decl.type, s.line, s.col, `variable '${s.name}'`);
  }
  for (const fn of res.fns) {
    if (fn.async) add(fn.pos.line, fn.pos.col, `async function '${fn.name}' is not supported by the WASM web backend (async/await and Promise are JavaScript-backend features) — ${backendHint}`);
    for (const p of fn.params) checkType(p.type, p.line, p.col, `parameter '${p.name}' of function '${fn.name}'`);
    checkType(fn.returnType, fn.pos.line, fn.pos.col, `return type of function '${fn.name}'`);
  }

  const onStmt = (s: Stmt): void => {
    if (s.kind === 'switch') add(s.line, s.col, `'switch' is not supported by the WASM web backend — ${backendHint}`);
    else if (s.kind === 'dowhile') add(s.line, s.col, `'do...while' is not supported by the WASM web backend — ${backendHint}`);
    else if (s.kind === 'throw') add(s.line, s.col, `'throw' is not supported by the WASM web backend — ${backendHint}`);
    else if (s.kind === 'try') add(s.line, s.col, `'try/catch' is not supported by the WASM web backend — ${backendHint}`);
  };
  const onExpr = (e: Expr): void => {
    if (e.kind === 'await') {
      add(e.line, e.col, `'await' is not supported by the WASM web backend — ${backendHint}`);
      return;
    }
    if (e.kind === 'null') {
      add(e.line, e.col, `'null' / optional types are not supported by the WASM web backend — ${backendHint}`);
      return;
    }
    if (e.kind === 'arrow') {
      add(e.line, e.col, `arrow functions and closures are not supported by the WASM web backend — ${backendHint}`);
      return;
    }
    if (e.kind === 'binary' && e.op === '??') {
      add(e.line, e.col, `'??' is not supported by the WASM web backend — ${backendHint}`);
      return;
    }
    if (e.kind !== 'call') return;
    if (e.builtin === 'web') {
      add(e.line, e.col, `'${e.webProp}' is not supported by the WASM web backend — ${backendHint}`);
      return;
    }
    if (e.builtin === 'json') {
      add(e.line, e.col, `'JSON.${e.webProp}' is not supported by the WASM web backend — ${backendHint}`);
      return;
    }
    if (e.builtin === 'array' && e.webProp && NEW_ARRAY_METHODS.has(e.webProp)) {
      add(e.line, e.col, `'${e.webProp}' array callbacks/methods are not supported by the WASM web backend — ${backendHint}`);
      return;
    }
    if (e.builtin === 'map' || e.builtin === 'set') {
      add(e.line, e.col, `Map/Set values are not supported by the WASM web backend — ${backendHint}`);
      return;
    }
    if (e.builtin === 'string' && e.webProp && NEW_STRING_METHODS.has(e.webProp)) {
      add(e.line, e.col, `'${e.webProp}' is not supported by the WASM web backend — ${backendHint}`);
      return;
    }
    if (e.builtin === 'math' && e.webProp && NEW_MATH.has(e.webProp)) {
      add(e.line, e.col, `'Math.${e.webProp}' is not supported by the WASM web backend — ${backendHint}`);
      return;
    }
    if (e.builtin === 'global' && (e.webProp === 'nowMs' || e.webProp === 'dateText')) {
      add(e.line, e.col, `'${e.webProp}' is not supported by the WASM web backend — ${backendHint}`);
      return;
    }
    if (e.builtin === 'element') {
      add(e.line, e.col, `element-handle method '${e.webProp}' is not supported by the WASM web backend — ${backendHint}`);
      return;
    }
    if (e.builtin === 'event') {
      add(e.line, e.col, `event method '${e.webProp}' is not supported by the WASM web backend — ${backendHint}`);
      return;
    }
    if (e.builtin === 'dom') {
      if (e.webProp && JS_ONLY_DOM.has(e.webProp)) {
        add(e.line, e.col, `'dom.${e.webProp}' (element handles) is not supported by the WASM web backend — ${backendHint}`);
        return;
      }
      if (e.webProp === 'on' && e.handler && (e.withEvent || e.handler.async)) {
        add(e.line, e.col, `event handlers with an Event parameter or async handlers are not supported by the WASM web backend; use a '(): void' handler — ${backendHint}`);
      }
    }
  };
  for (const s of res.topStmts) {
    if (s.kind !== 'func') visitStmt(s, onExpr, onStmt);
  }
  for (const fn of res.fns) {
    for (const s of fn.body) visitStmt(s, onExpr, onStmt);
  }
  return diags;
}

function visitExpr(e: Expr, onExpr: (e: Expr) => void, onStmt?: (s: Stmt) => void): void {
  onExpr(e);
  switch (e.kind) {
    case 'number': case 'float': case 'string': case 'boolean': case 'ident': case 'null':
      return;
    case 'template':
      for (const p of e.parts) if (typeof p !== 'string') visitExpr(p, onExpr, onStmt);
      return;
    case 'unary': case 'update':
      visitExpr(e.expr ?? e.target, onExpr, onStmt);
      return;
    case 'await':
      visitExpr(e.expr, onExpr, onStmt);
      return;
    case 'arrow':
      if (e.exprBody) visitExpr(e.exprBody, onExpr, onStmt);
      else for (const st of e.body) visitStmt(st, onExpr, onStmt);
      return;
    case 'binary': case 'logical':
      visitExpr(e.left, onExpr, onStmt);
      visitExpr(e.right, onExpr, onStmt);
      return;
    case 'cond':
      visitExpr(e.test, onExpr, onStmt);
      visitExpr(e.consequent, onExpr, onStmt);
      visitExpr(e.alternate, onExpr, onStmt);
      return;
    case 'call':
      visitExpr(e.callee, onExpr, onStmt);
      for (const a of e.args) visitExpr(a, onExpr, onStmt);
      return;
    case 'member':
      visitExpr(e.object, onExpr, onStmt);
      return;
    case 'index':
      visitExpr(e.object, onExpr, onStmt);
      visitExpr(e.index, onExpr, onStmt);
      return;
    case 'array':
      for (const el of e.elements) visitExpr(el, onExpr, onStmt);
      return;
    case 'object':
      for (const f of e.fields) visitExpr(f.value, onExpr, onStmt);
      return;
    case 'assign':
      visitExpr(e.target, onExpr, onStmt);
      visitExpr(e.value, onExpr, onStmt);
      return;
  }
}

function visitStmt(s: Stmt, onExpr: (e: Expr) => void, onStmt?: (s: Stmt) => void): void {
  onStmt?.(s);
  switch (s.kind) {
    case 'let':
      if (s.init) visitExpr(s.init, onExpr, onStmt);
      return;
    case 'expr':
      visitExpr(s.expr, onExpr, onStmt);
      return;
    case 'block':
      for (const st of s.body) visitStmt(st, onExpr, onStmt);
      return;
    case 'if':
      visitExpr(s.test, onExpr, onStmt);
      visitStmt(s.consequent, onExpr, onStmt);
      if (s.alternate) visitStmt(s.alternate, onExpr, onStmt);
      return;
    case 'switch':
      visitExpr(s.disc, onExpr, onStmt);
      for (const c of s.cases) {
        if (c.test) visitExpr(c.test, onExpr, onStmt);
        for (const st of c.body) visitStmt(st, onExpr, onStmt);
      }
      return;
    case 'dowhile':
      visitStmt(s.body, onExpr, onStmt);
      visitExpr(s.test, onExpr, onStmt);
      return;
    case 'throw':
      visitExpr(s.value, onExpr, onStmt);
      return;
    case 'try':
      for (const st of s.body) visitStmt(st, onExpr, onStmt);
      for (const st of s.catchBody) visitStmt(st, onExpr, onStmt);
      return;
    case 'while':
      visitExpr(s.test, onExpr, onStmt);
      visitStmt(s.body, onExpr, onStmt);
      return;
    case 'for':
      if (s.init) {
        if (s.init.kind === 'let') visitStmt(s.init, onExpr, onStmt);
        else visitExpr(s.init.expr, onExpr, onStmt);
      }
      if (s.test) visitExpr(s.test, onExpr, onStmt);
      if (s.update) visitExpr(s.update, onExpr, onStmt);
      visitStmt(s.body, onExpr, onStmt);
      return;
    case 'forof':
      visitExpr(s.iterable, onExpr, onStmt);
      visitStmt(s.body, onExpr, onStmt);
      return;
    case 'return':
      if (s.value) visitExpr(s.value, onExpr, onStmt);
      return;
    case 'break': case 'continue': case 'func':
      return;
  }
}

interface LoopCtx {
  kind: 'while' | 'for' | 'forof';
  updateCode?: string;
}

class WasmWebGenerator {
  res: CheckResult;
  mutableGlobals = new Map<Decl, Expr | undefined>();
  constGlobals = new Map<Decl, Expr>();
  stateFns = new Map<FnInfo, boolean>();
  hostFns = new Map<FnInfo, boolean>();
  handlers: FnInfo[] = [];
  needGetText = false;
  needGetValue = false;
  needGetAttr = false;
  needJsonString = false;
  mainUsesHost = false;
  usesHost = false;
  diags: Diagnostic[] = [];

  body: string[] = [];
  indent = 0;
  loops: LoopCtx[] = [];

  constructor(res: CheckResult) {
    this.res = res;
  }

  line(text: string): void {
    this.body.push('    '.repeat(this.indent) + text);
  }

  blank(): void {
    if (this.body.length > 0 && this.body[this.body.length - 1] !== '') this.body.push('');
  }

  run(): WasmWebOutput {
    this.collectGlobals();
    if (this.diags.length > 0) throw new CompileError(this.diags);
    this.analyzeFunctions();
    this.collectHandlers();

    for (const fn of this.res.fns) this.emitFunction(fn);
    this.emitMain();
    this.emitExport('bs_state_size', 'pub fn bs_web_state_size() -> u64 { std.mem.size_of<BsState>() }');
    for (const h of this.handlers) this.emitHandlerWrapper(h);
    this.line('pub fn main() {');
    this.line('}');

    const out: string[] = [];
    out.push('// Generated by BloodScript v0.1 (WASM web backend via Blood). Do not edit by hand.');
    out.push('namespace bs_script');
    out.push('');
    out.push(...this.preambleLines());
    const helpers = this.helperLines();
    if (helpers.length > 0) out.push(...helpers);
    out.push(...this.body);
    return {
      blood: out.join('\n') + '\n',
      handlers: this.handlers.map((h) => `bs_h_${mangle(h.name)}`),
      usesHost: this.usesHost || this.mainUsesHost || [...this.hostFns.values()].some(Boolean) || this.needGetText || this.needGetValue || this.needGetAttr,
    };
  }

  // ------------------------------------------------------------- validation

  collectGlobals(): void {
    for (const s of this.res.topStmts) {
      if (s.kind !== 'let' || !s.decl) continue;
      if (s.declKind === 'let') {
        this.mutableGlobals.set(s.decl, s.init);
        const t = s.decl.type;
        if (t.kind !== 'number' && t.kind !== 'float' && t.kind !== 'boolean') {
          this.diags.push({
            line: s.line,
            col: s.col,
            message: `mutable global '${s.name}' of type ${typeToString(t)} is not supported on the WASM web backend yet (use number, float or boolean, or declare it const)`,
          });
        }
      } else {
        const bad = s.init ? this.findNonConst(s.init) : s;
        if (bad) {
          this.diags.push({
            line: bad.line,
            col: bad.col,
            message: `const global '${s.name}' must be initialized with a constant expression on the WASM web backend`,
          });
        } else if (s.init) {
          this.constGlobals.set(s.decl, s.init);
        }
      }
    }
  }

  findNonConst(e: Expr): Expr | null {
    switch (e.kind) {
      case 'number': case 'float': case 'string': case 'boolean':
        return null;
      case 'template':
        for (const p of e.parts) {
          if (typeof p === 'string') continue;
          const bad = this.findNonConst(p);
          if (bad) return bad;
        }
        return null;
      case 'unary':
        return this.findNonConst(e.expr);
      case 'binary': case 'logical':
        return this.findNonConst(e.left) ?? this.findNonConst(e.right);
      case 'cond':
        return this.findNonConst(e.test) ?? this.findNonConst(e.consequent) ?? this.findNonConst(e.alternate);
      case 'array': {
        for (const el of e.elements) {
          const bad = this.findNonConst(el);
          if (bad) return bad;
        }
        return null;
      }
      case 'object': {
        for (const f of e.fields) {
          const bad = this.findNonConst(f.value);
          if (bad) return bad;
        }
        return null;
      }
      case 'ident':
        return e.decl && this.constGlobals.has(e.decl) ? null : e;
      default:
        return e;
    }
  }

  // ------------------------------------------------------------- analysis

  analyzeFunctions(): void {
    for (const fn of this.res.fns) {
      let state = false;
      let host = false;
      const onExpr = (e: Expr): void => {
        if (e.kind === 'ident' && e.decl && this.mutableGlobals.has(e.decl)) state = true;
        if (e.kind === 'call' && (e.builtin === 'dom' || e.builtin === 'console.log')) host = true;
      };
      for (const s of fn.body) visitStmt(s, onExpr);
      this.stateFns.set(fn, state);
      this.hostFns.set(fn, host);
    }
    let changed = true;
    while (changed) {
      changed = false;
      for (const fn of this.res.fns) {
        if (!this.stateFns.get(fn)) {
          for (const c of fn.calls) {
            const callee = this.res.fnMap.get(c);
            if (callee && this.stateFns.get(callee)) {
              this.stateFns.set(fn, true);
              changed = true;
              break;
            }
          }
        }
        if (!this.hostFns.get(fn)) {
          for (const c of fn.calls) {
            const callee = this.res.fnMap.get(c);
            if (callee && this.hostFns.get(callee)) {
              this.hostFns.set(fn, true);
              changed = true;
              break;
            }
          }
        }
      }
    }
  }

  addHandler(fn: FnInfo): void {
    if (!this.handlers.includes(fn)) this.handlers.push(fn);
  }

  collectHandlers(): void {
    let mainDirectHost = false;
    const onExpr = (e: Expr): void => {
      if (e.kind === 'call' && (e.builtin === 'dom' || e.builtin === 'console.log')) mainDirectHost = true;
      if (e.kind === 'call' && e.builtin === 'dom' && e.webProp === 'on' && e.handler) this.addHandler(e.handler);
    };
    for (const s of this.res.topStmts) {
      if (s.kind === 'func') continue;
      visitStmt(s, onExpr);
    }
    for (const fn of this.res.fns) {
      for (const s of fn.body) {
        visitStmt(s, (e) => {
          if (e.kind === 'call' && e.builtin === 'dom' && e.webProp === 'on' && e.handler) this.addHandler(e.handler);
        });
      }
    }
    let mainHost = mainDirectHost;
    for (const c of this.res.main.calls) {
      const callee = this.res.fnMap.get(c);
      if (callee && this.hostFns.get(callee)) mainHost = true;
    }
    this.mainUsesHost = mainHost;
  }

  // ------------------------------------------------------------- preamble

  preambleLines(): string[] {
    const out: string[] = [];
    out.push('extern service Host {');
    out.push('    fn log(msg: [u8]) = "host_log"');
    out.push('    fn on(id: [u8], event: [u8], handler: [u8]) = "host_on"');
    out.push('    fn set_text(id: [u8], text: [u8]) = "host_set_text"');
    out.push('    fn get_text(id: [u8], mut out: [u8]) -> u64 = "host_get_text"');
    out.push('    fn set_html(id: [u8], html: [u8]) = "host_set_html"');
    out.push('    fn set_value(id: [u8], value: [u8]) = "host_set_value"');
    out.push('    fn get_value(id: [u8], mut out: [u8]) -> u64 = "host_get_value"');
    out.push('    fn set_checked(id: [u8], value: bool) = "host_set_checked"');
    out.push('    fn is_checked(id: [u8]) -> bool = "host_is_checked"');
    out.push('    fn add_class(id: [u8], cls: [u8]) = "host_add_class"');
    out.push('    fn remove_class(id: [u8], cls: [u8]) = "host_remove_class"');
    out.push('    fn toggle_class(id: [u8], cls: [u8]) -> bool = "host_toggle_class"');
    out.push('    fn has_class(id: [u8], cls: [u8]) -> bool = "host_has_class"');
    out.push('    fn set_style(id: [u8], prop: [u8], value: [u8]) = "host_set_style"');
    out.push('    fn show(id: [u8]) = "host_show"');
    out.push('    fn hide(id: [u8]) = "host_hide"');
    out.push('    fn set_attr(id: [u8], name: [u8], value: [u8]) = "host_set_attr"');
    out.push('    fn get_attr(id: [u8], name: [u8], mut out: [u8]) -> u64 = "host_get_attr"');
    out.push('}');
    out.push('');
    out.push('@repr(C)');
    out.push('struct BsState {');
    if (this.mutableGlobals.size === 0) {
      out.push('    unused_field: i64');
    } else {
      for (const decl of this.mutableGlobals.keys()) {
        out.push(`    ${decl.blood}: ${bloodType(decl.type)}`);
      }
    }
    out.push('}');
    out.push('');
    return out;
  }

  helperLines(): string[] {
    const out: string[] = [];
    const emitHelper = (name: string, params: string, call: string): void => {
      out.push(`priv fn ${name}(${params}) -> str ${HOST} {`);
      out.push(`    let buf: Vec<u8> = Vec.filled(${BUF_SIZE}u64, 0u8)`);
      out.push(`    let n = ${call}`);
      out.push(`    let k = if n > ${BUF_SIZE}u64 { ${BUF_SIZE}u64 } else { n }`);
      out.push('    std.Vec.to_str_range(buf, 0u64, k) ?? ""');
      out.push('}');
      out.push('');
    };
    if (this.needGetText) emitHelper('bsw_get_text', 'id: str', `Host.get_text(id, mut buf.slice_mut(0u64, ${BUF_SIZE}u64))`);
    if (this.needGetValue) emitHelper('bsw_get_value', 'id: str', `Host.get_value(id, mut buf.slice_mut(0u64, ${BUF_SIZE}u64))`);
    if (this.needGetAttr) emitHelper('bsw_get_attr', 'id: str, name: str', `Host.get_attr(id, name, mut buf.slice_mut(0u64, ${BUF_SIZE}u64))`);
    if (this.needJsonString) out.push(...JSON_STRING_HELPER, '');
    return out;
  }

  // ------------------------------------------------------------- functions

  emitFunction(fn: FnInfo): void {
    const usesState = this.stateFns.get(fn) === true;
    const usesHost = this.hostFns.get(fn) === true;
    const params = [
      ...(usesState ? ['mut st: BsState'] : []),
      ...fn.params.map((p) => `${p.blood}: ${bloodType(p.type)}`),
    ].join(', ');
    let sig = `priv fn ${fn.blood}(${params})`;
    if (fn.returnType.kind !== 'void') sig += ` -> ${bloodType(fn.returnType)}`;
    if (usesHost) sig += ` ${HOST}`;
    this.line(`${sig} {`);
    this.indent++;
    this.loops = [];
    for (const st of fn.body) this.emitStmt(st);
    this.loops = [];
    this.indent--;
    this.line('}');
    this.blank();
  }

  emitExport(name: string, sig: string): void {
    this.line(`@export("${name}")`);
    this.line(sig);
    this.blank();
  }

  emitHandlerWrapper(h: FnInfo): void {
    const usesState = this.stateFns.get(h) === true;
    const usesHost = this.hostFns.get(h) === true;
    this.line(`@export("bs_h_${mangle(h.name)}")`);
    let sig = `pub fn wrap_${mangle(h.name)}(${usesState ? 'mut st: BsState' : ''})`;
    if (usesHost) sig += ` ${HOST}`;
    this.line(`${sig} {`);
    this.line(`    ${h.blood}(${usesState ? 'mut st' : ''})`);
    this.line('}');
    this.blank();
  }

  emitMain(): void {
    let sig = 'pub fn bs_web_main(mut st: BsState)';
    if (this.mainUsesHost) sig += ` ${HOST}`;
    this.line('@export("bs_main")');
    this.line(`${sig} {`);
    this.indent++;
    this.loops = [];
    for (const s of this.res.topStmts) {
      if (s.kind === 'func') continue;
      if (s.kind === 'let' && s.decl) {
        if (this.constGlobals.has(s.decl)) continue; // inlined at each use
        const init = s.init ? this.expr(s.init) : defaultFor(s.decl.type);
        this.line(`st.${s.decl.blood} = ${init}`);
        continue;
      }
      this.emitStmt(s);
    }
    this.loops = [];
    this.indent--;
    this.line('}');
    this.blank();
  }

  // ------------------------------------------------------------- statements

  emitBody(s: Stmt): void {
    if (s.kind === 'block') {
      for (const st of s.body) this.emitStmt(st);
    } else {
      this.emitStmt(s);
    }
  }

  emitStmt(s: Stmt): void {
    switch (s.kind) {
      case 'let': {
        const decl = s.decl as Decl;
        const init = s.init ? this.expr(s.init) : defaultFor(decl.type);
        this.line(`let ${decl.blood}: ${bloodType(decl.type)} = ${init}`);
        return;
      }
      case 'expr': {
        const code = this.exprEffect(s.expr);
        const t = s.expr.ty;
        if (s.expr.kind !== 'assign' && s.expr.kind !== 'update' && t && t.kind !== 'void') {
          this.line(`let _ = ${code}`);
        } else {
          this.line(code);
        }
        return;
      }
      case 'block':
        for (const st of s.body) this.emitStmt(st);
        return;
      case 'if':
        this.emitIf(s, 'if');
        return;
      case 'while':
        this.line(`while ${this.expr(s.test)} {`);
        this.indent++;
        this.loops.push({ kind: 'while' });
        this.emitBody(s.body);
        this.loops.pop();
        this.indent--;
        this.line('}');
        return;
      case 'for':
        this.emitFor(s);
        return;
      case 'forof': {
        const decl = s.decl as Decl;
        this.line(`for ${decl.blood} in ${this.expr(s.iterable)} {`);
        this.indent++;
        this.loops.push({ kind: 'forof' });
        this.emitBody(s.body);
        this.loops.pop();
        this.indent--;
        this.line('}');
        return;
      }
      case 'return':
        this.line(s.value ? `return ${this.expr(s.value)}` : 'return');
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

  emitIf(s: Stmt & { kind: 'if' }, keyword: string): void {
    this.line(`${keyword} ${this.expr(s.test)} {`);
    this.indent++;
    this.emitBody(s.consequent);
    this.indent--;
    if (!s.alternate) {
      this.line('}');
      return;
    }
    if (s.alternate.kind === 'if') {
      this.emitIf(s.alternate, '} else if');
      return;
    }
    this.line('} else {');
    this.indent++;
    this.emitBody(s.alternate);
    this.indent--;
    this.line('}');
  }

  emitFor(s: Stmt & { kind: 'for' }): void {
    if (s.init) {
      if (s.init.kind === 'let') this.emitStmt(s.init);
      else this.line(this.exprEffect(s.init.expr));
    }
    const test = s.test ? this.expr(s.test) : 'true';
    const updateCode = s.update ? this.exprEffect(s.update) : undefined;
    this.line(`while ${test} {`);
    this.indent++;
    this.loops.push({ kind: 'for', updateCode });
    this.emitBody(s.body);
    this.loops.pop();
    if (updateCode) this.line(updateCode);
    this.indent--;
    this.line('}');
  }

  exprEffect(e: Expr): string {
    if (e.kind === 'assign') return this.assignCode(e);
    if (e.kind === 'update') return this.updateCode(e);
    return this.expr(e);
  }

  // ------------------------------------------------------------- lvalues

  receiver(e: Expr): string {
    if (e.kind === 'ident' || e.kind === 'member' || e.kind === 'index') return this.place(e);
    return this.expr(e);
  }

  place(e: Expr): string {
    switch (e.kind) {
      case 'ident': {
        const decl = e.decl as Decl;
        if (this.constGlobals.has(decl)) return `(${this.expr(this.constGlobals.get(decl) as Expr)})`;
        if (this.mutableGlobals.has(decl)) return `st.${decl.blood}`;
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
    const tt = e.target.ty as Type;
    if (e.op === '=') return `${lhs} = ${this.expr(e.value)}`;
    if (e.op === '+=' && tt.kind === 'string') {
      const valueCode = (e.value.ty as Type).kind === 'string' ? this.expr(e.value) : `"\${${this.expr(e.value)}}"`;
      return `${lhs} = std.text.concat(${lhs}, ${valueCode})`;
    }
    return `${lhs} ${e.op} ${this.expr(e.value)}`;
  }

  updateCode(e: Expr & { kind: 'update' }): string {
    const lhs = this.place(e.target);
    const tt = e.target.ty as Type;
    const step = tt.kind === 'float' ? '1.0f64' : '1i64';
    return e.op === '++' ? `${lhs} += ${step}` : `${lhs} -= ${step}`;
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
      case 'template': {
        let out = '"';
        for (const p of e.parts) {
          if (typeof p === 'string') out += escapeStringBody(p);
          else out += `\${${this.expr(p)}}`;
        }
        return out + '"';
      }
      case 'ident': {
        const decl = e.decl as Decl;
        if (this.constGlobals.has(decl)) return this.expr(this.constGlobals.get(decl) as Expr);
        if (this.mutableGlobals.has(decl)) return `st.${decl.blood}`;
        return isScalar(decl.type) ? decl.blood : `${decl.blood}.clone()`;
      }
      case 'unary': {
        const inner = this.expr(e.expr);
        if (e.op === '!') return `(!${inner})`;
        if (e.op === '+') return `(${inner})`;
        return (e.ty as Type).kind === 'float' ? `(0.0f64 - ${inner})` : `(0i64 - ${inner})`;
      }
      case 'binary': {
        const left = this.expr(e.left);
        const right = this.expr(e.right);
        if (e.op === '+' && (e.ty as Type).kind === 'string') {
          const l = (e.left.ty as Type).kind === 'string' ? left : `"\${${left}}"`;
          const r = (e.right.ty as Type).kind === 'string' ? right : `"\${${right}}"`;
          return `std.text.concat(${l}, ${r})`;
        }
        return `(${left} ${e.op} ${right})`;
      }
      case 'logical':
        return `(${this.expr(e.left)} ${e.op} ${this.expr(e.right)})`;
      case 'cond':
        return `(if ${this.expr(e.test)} { ${this.expr(e.consequent)} } else { ${this.expr(e.alternate)} })`;
      case 'call': {
        if (e.builtin === 'console.log') {
          this.usesHost = true;
          if (e.args.length === 0) return 'Host.log("")';
          const parts = e.args.map((a) => `\${${this.expr(a)}}`).join(' ');
          return `Host.log("${parts}")`;
        }
        if (e.builtin === 'array.push') {
          const recv = e.callee.kind === 'member' ? e.callee.object : e.callee;
          return `${this.place(recv)}.push(${this.expr(e.args[0])})`;
        }
        if (e.builtin === 'array.join') {
          const recv = e.callee.kind === 'member' ? e.callee.object : e.callee;
          return `std.text.join(${this.receiver(recv)}, ${this.expr(e.args[0])})`;
        }
        if (e.builtin === 'dom') {
          return this.domCall(e);
        }
        if (e.builtin === 'string') {
          return this.stringMethod(e);
        }
        if (e.builtin === 'math') {
          return this.mathCall(e);
        }
        if (e.builtin === 'global') {
          const a = this.expr(e.args[0]);
          if (e.webProp === 'jsonString') {
            this.needJsonString = true;
            return `bsw_json_string(${a})`;
          }
          return e.webProp === 'parseInt'
            ? `(std.num.parse_i64(${a}.trim()) ?? 0i64)`
            : `(std.num.parse_f64(${a}.trim()) ?? 0.0f64)`;
        }
        const fn = e.fn as FnInfo;
        const callArgs = [
          ...(this.stateFns.get(fn) ? ['mut st'] : []),
          ...e.args.map((a) => this.expr(a)),
        ].join(', ');
        return `${fn.blood}(${callArgs})`;
      }
      case 'member': {
        const ot = e.object.ty as Type;
        if ((ot.kind === 'array' || ot.kind === 'string') && e.property === 'length') {
          return `${this.receiver(e.object)}.len().to_i64()`;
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
          return `Vec.new<${bloodType(t.elem)}>()`;
        }
        return `[${e.elements.map((el) => this.expr(el)).join(', ')}]`;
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
        throw new Error(`internal: ${e.kind} expression used as a value`);
    }
  }

  domCall(e: Expr & { kind: 'call' }): string {
    const prop = e.webProp as string;
    this.usesHost = true;
    if (prop === 'on') {
      const h = e.handler as FnInfo;
      return `Host.on(${this.expr(e.args[0])}, ${this.expr(e.args[1])}, "bs_h_${mangle(h.name)}")`;
    }
    const A = e.args.map((a) => this.expr(a));
    switch (prop) {
      case 'setText': return `Host.set_text(${A[0]}, ${A[1]})`;
      case 'getText': this.needGetText = true; return `bsw_get_text(${A[0]})`;
      case 'setHtml': return `Host.set_html(${A[0]}, ${A[1]})`;
      case 'setValue': return `Host.set_value(${A[0]}, ${A[1]})`;
      case 'getValue': this.needGetValue = true; return `bsw_get_value(${A[0]})`;
      case 'setChecked': return `Host.set_checked(${A[0]}, ${A[1]})`;
      case 'isChecked': return `Host.is_checked(${A[0]})`;
      case 'addClass': return `Host.add_class(${A[0]}, ${A[1]})`;
      case 'removeClass': return `Host.remove_class(${A[0]}, ${A[1]})`;
      case 'toggleClass': return `Host.toggle_class(${A[0]}, ${A[1]})`;
      case 'hasClass': return `Host.has_class(${A[0]}, ${A[1]})`;
      case 'setStyle': return `Host.set_style(${A[0]}, ${A[1]}, ${A[2]})`;
      case 'show': return `Host.show(${A[0]})`;
      case 'hide': return `Host.hide(${A[0]})`;
      case 'setAttr': return `Host.set_attr(${A[0]}, ${A[1]}, ${A[2]})`;
      case 'getAttr': this.needGetAttr = true; return `bsw_get_attr(${A[0]}, ${A[1]})`;
      default: throw new Error(`internal: unknown dom call '${prop}'`);
    }
  }

  stringMethod(e: Expr & { kind: 'call' }): string {
    const recvExpr = e.callee.kind === 'member' ? e.callee.object : e.callee;
    const r = this.receiver(recvExpr);
    const a = e.args.map((x) => this.expr(x));
    switch (e.webProp) {
      case 'trim': return `${r}.trim()`;
      case 'startsWith': return `${r}.starts_with(${a[0]})`;
      case 'endsWith': return `${r}.ends_with(${a[0]})`;
      case 'contains': return `${r}.contains(${a[0]})`;
      case 'indexOf':
        return `(try { let _idx = ${r}.find(${a[0]})?; _idx.to_i64() } catch { NotFound { .. } => 0i64 - 1i64 })`;
      case 'replace': return `${r}.replace(${a[0]}, ${a[1]})`;
      case 'split': return `${r}.split(${a[0]})`;
      default: throw new Error(`internal: unknown string method '${e.webProp}'`);
    }
  }

  mathCall(e: Expr & { kind: 'call' }): string {
    const A = e.args.map((a) => this.expr(a));
    switch (e.webProp) {
      case 'abs': return (e.ty as Type).kind === 'float' ? `std.f64.abs(${A[0]})` : `std.i64.abs(${A[0]})`;
      case 'min': return `std.num.min(${A[0]}, ${A[1]})`;
      case 'max': return `std.num.max(${A[0]}, ${A[1]})`;
      case 'sqrt': return `std.f64.sqrt(${A[0]})`;
      case 'floor': return `std.f64.floor(${A[0]})`;
      case 'ceil': return `std.f64.ceil(${A[0]})`;
      case 'round': return `std.f64.round(${A[0]})`;
      default: throw new Error(`internal: unknown Math call '${e.webProp}'`);
    }
  }
}

function bloodType(t: Type): string {
  switch (t.kind) {
    case 'number': return 'i64';
    case 'float': return 'f64';
    case 'string': return 'str';
    case 'boolean': return 'bool';
    case 'void': return '()';
    case 'array': return `Vec<${bloodType(t.elem)}>`;
    case 'object': return t.name;
  }
}

function defaultFor(t: Type): string {
  switch (t.kind) {
    case 'number': return '0i64';
    case 'float': return '0.0f64';
    case 'string': return '""';
    case 'boolean': return 'false';
    case 'array': return `Vec.new<${bloodType(t.elem)}>()`;
    case 'void': return '()';
    case 'object': return '// unreachable';
  }
}

function isScalar(t: Type): boolean {
  return t.kind === 'number' || t.kind === 'float' || t.kind === 'boolean' || t.kind === 'void';
}

function normalizeInt(value: string): string {
  const stripped = value.replace(/^0+(?=\d)/, '');
  return stripped.length === 0 ? '0' : stripped;
}

function escapeStringBody(s: string): string {
  let out = '';
  for (const ch of s) {
    switch (ch) {
      case '\\': out += '\\\\'; break;
      case '"': out += '\\"'; break;
      case '\n': out += '\\n'; break;
      case '\r': out += '\\r'; break;
      case '\t': out += '\\t'; break;
      case '$': out += '$$'; break;
      default: out += ch; break;
    }
  }
  return out;
}

function bloodString(s: string): string {
  return `"${escapeStringBody(s)}"`;
}
