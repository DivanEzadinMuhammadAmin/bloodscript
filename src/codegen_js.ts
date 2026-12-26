import type { Decl, Expr, FnInfo, ObjectInfo, Stmt, Type } from './ast.ts';
import type { CheckResult } from './checker.ts';

export interface JsOptions {
  /** Name of the generated entry function (default "__bs_main"). */
  mainName?: string;
  /** Web mode: emit the DOM runtime helpers used by dom.* calls and browser built-ins. */
  web?: boolean;
  /** Run the program body whenever the module is evaluated (browser apps) instead of only when run directly. */
  alwaysRunMain?: boolean;
  /** Test mode: run registered test() handlers, print TAP-style results and set exit code 1 on failures. */
  testHarness?: boolean;
  /** REPL mode: emit a script chunk (no imports/exports/runner); only top-level statements from this index run. */
  replStart?: number;
}

/** Compiles checked BloodScript to an ES module (JavaScript backend). */
export function generateJs(res: CheckResult, options: JsOptions = {}): string {
  return new JsGenerator(res, options).run();
}

function isCopyType(t: Type): boolean {
  if (t.kind === 'array' || t.kind === 'object' || t.kind === 'map' || t.kind === 'set') return true;
  if (t.kind === 'optional') return isCopyType(t.elem);
  return false;
}

function defaultJs(t: Type): string {
  switch (t.kind) {
    case 'number':
    case 'float':
      return '0';
    case 'string':
      return '""';
    case 'boolean':
      return 'false';
    case 'array':
      return '[]';
    case 'map':
      return 'new Map()';
    case 'set':
      return 'new Set()';
    case 'json':
    case 'element':
    case 'event':
    case 'optional':
      return 'null';
    case 'void':
    case 'promise':
    case 'object':
    case 'function':
      return 'undefined';
    case 'null':
      return 'null';
    default:
      return 'undefined';
  }
}

/**
 * Browser runtime helpers emitted into web-mode modules (JavaScript backend).
 * Plain ES2020, no backticks / template placeholders so it can live in a TS template literal.
 */
const WEB_RUNTIME = [
  'function __bs_bg(p) {',
  '  if (p && typeof p.catch === "function") p.catch((err) => { console.error(err); });',
  '  return p;',
  '}',
  'function __bs_ev(ev) {',
  '  const t = ev && ev.target;',
  '  return {',
  '    type: String((ev && ev.type) || ""),',
  '    key: String((ev && ev.key) || ""),',
  '    targetId: String((t && t.id) || ""),',
  '    value: t && "value" in t ? String(t.value ?? "") : "",',
  '    checked: Boolean(t && t.checked),',
  '    data: ev && ev.data !== undefined ? String(ev.data) : "",',
  '    clientX: Math.trunc(Number((ev && ev.clientX) || 0)),',
  '    clientY: Math.trunc(Number((ev && ev.clientY) || 0)),',
  '    button: Math.trunc(Number((ev && ev.button) || 0)),',
  '    shiftKey: Boolean(ev && ev.shiftKey),',
  '    ctrlKey: Boolean(ev && ev.ctrlKey),',
  '    altKey: Boolean(ev && ev.altKey),',
  '    metaKey: Boolean(ev && ev.metaKey),',
  '    _raw: ev,',
  '  };',
  '}',
  'function __bs_prevent(e) { if (e && e._raw && e._raw.preventDefault) e._raw.preventDefault(); }',
  'function __bs_stop(e) { if (e && e._raw && e._raw.stopPropagation) e._raw.stopPropagation(); }',
  'function __bs_q(sel) { return document.querySelector(sel); }',
  'function __bs_qa(sel) { return Array.from(document.querySelectorAll(sel)); }',
  'function __bs_create(tag) { return document.createElement(tag); }',
  'function __bs_append(parent, child) { if (parent && child) parent.appendChild(child); }',
  'function __bs_remove_el(el) { if (el && el.remove) el.remove(); }',
  'function __bs_clear_el(el) { if (el) el.replaceChildren(); }',
  'function __bs_get(el, prop) {',
  '  if (!el) return prop === "checked" || prop === "hidden" ? false : "";',
  '  if (prop === "text") return el.textContent ?? "";',
  '  if (prop === "html") return el.innerHTML ?? "";',
  '  if (prop === "value") return String(el.value ?? "");',
  '  if (prop === "checked") return Boolean(el.checked);',
  '  if (prop === "id") return String(el.id ?? "");',
  '  return Boolean(el.hidden);',
  '}',
  'function __bs_setprop(el, prop, v) {',
  '  if (!el) return;',
  '  if (prop === "text") el.textContent = v;',
  '  else if (prop === "html") el.innerHTML = v;',
  '  else if (prop === "value") el.value = v;',
  '  else if (prop === "checked") el.checked = !!v;',
  '  else if (prop === "id") el.id = v;',
  '  else el.hidden = !!v;',
  '}',
  'function __bs_class(el, cls, op) {',
  '  if (!el) return op === "toggle" || op === "has" ? false : undefined;',
  '  if (op === "add") { el.classList.add(cls); return undefined; }',
  '  if (op === "remove") { el.classList.remove(cls); return undefined; }',
  '  if (op === "toggle") return el.classList.toggle(cls);',
  '  return el.classList.contains(cls);',
  '}',
  'function __bs_attr(el, name) { return (el && el.getAttribute(name)) ?? ""; }',
  'function __bs_setattr(el, name, v) { if (el) el.setAttribute(name, v); }',
  'function __bs_show_el(el) { if (el) el.style.display = ""; }',
  'function __bs_hide_el(el) { if (el) el.style.display = "none"; }',
  'function __bs_on(el, ev, fn, withEvent, isAsync) {',
  '  if (!el) return;',
  '  el.addEventListener(ev, (raw) => {',
  '    const result = withEvent ? fn(__bs_ev(raw)) : fn();',
  '    if (isAsync) __bs_bg(result);',
  '  });',
  '}',
  'function __bs_res(r) {',
  '  return r.text().then((text) => ({ ok: !!r.ok, status: Math.trunc(r.status), text: text }));',
  '}',
  'function __bs_fetch(url) { return fetch(url).then(__bs_res); }',
  'function __bs_request(url, method, contentType, body) {',
  '  const opts = { method: method, headers: {} };',
  '  if (contentType) opts.headers["Content-Type"] = contentType;',
  '  if (body.length > 0) opts.body = body;',
  '  return fetch(url, opts).then(__bs_res);',
  '}',
  'function __bs_ls_get(k) { try { return window.localStorage.getItem(k) ?? ""; } catch (e) { return ""; } }',
  'function __bs_ls_set(k, v) { try { window.localStorage.setItem(k, v); } catch (e) {} }',
  'function __bs_ls_remove(k) { try { window.localStorage.removeItem(k); } catch (e) {} }',
  'function __bs_ss_get(k) { try { return window.sessionStorage.getItem(k) ?? ""; } catch (e) { return ""; } }',
  'function __bs_ss_set(k, v) { try { window.sessionStorage.setItem(k, v); } catch (e) {} }',
  'function __bs_ss_remove(k) { try { window.sessionStorage.removeItem(k); } catch (e) {} }',
  'function __bs_hash_get() { return window.location.hash.replace(/^#/, ""); }',
  'function __bs_hash_set(v) { window.location.hash = v; }',
  'function __bs_path_get() { return window.location.pathname + window.location.search; }',
  'function __bs_push_path(p) { window.history.pushState({}, "", p); }',
  'function __bs_replace_path(p) { window.history.replaceState({}, "", p); }',
  'function __bs_on_hash(fn, withEvent, isAsync) {',
  '  window.addEventListener("hashchange", (raw) => {',
  '    const result = withEvent ? fn(__bs_ev(raw)) : fn();',
  '    if (isAsync) __bs_bg(result);',
  '  });',
  '}',
  'function __bs_on_pop(fn, withEvent, isAsync) {',
  '  window.addEventListener("popstate", (raw) => {',
  '    const result = withEvent ? fn(__bs_ev(raw)) : fn();',
  '    if (isAsync) __bs_bg(result);',
  '  });',
  '}',
  'const __bs_conns = new Map();',
  'let __bs_conn_seq = 0;',
  'function __bs_conn_fire(fn, withEvent, isAsync, raw) {',
  '  const result = withEvent ? fn(__bs_ev(raw)) : fn();',
  '  if (isAsync) __bs_bg(result);',
  '}',
  'function __bs_sse_open(url, fn, withEvent, isAsync) {',
  '  const id = ++__bs_conn_seq;',
  '  const es = new EventSource(url);',
  '  const fire = (raw) => __bs_conn_fire(fn, withEvent, isAsync, raw);',
  '  es.onmessage = fire;',
  '  es.onerror = fire;',
  '  __bs_conns.set(id, { kind: "sse", sock: es, queue: [] });',
  '  return id;',
  '}',
  'function __bs_sse_close(id) {',
  '  const c = __bs_conns.get(id);',
  '  if (c && c.kind === "sse") { try { c.sock.close(); } catch (e) {} __bs_conns.delete(id); }',
  '}',
  'function __bs_ws_open(url, fn, withEvent, isAsync) {',
  '  const id = ++__bs_conn_seq;',
  '  const target = url.startsWith("/") ? (window.location.protocol === "https:" ? "wss:" : "ws:") + "//" + window.location.host + url : url;',
  '  const ws = new WebSocket(target);',
  '  const conn = { kind: "ws", sock: ws, queue: [] };',
  '  const fire = (raw) => __bs_conn_fire(fn, withEvent, isAsync, raw);',
  '  ws.onopen = (raw) => { for (const m of conn.queue.splice(0)) ws.send(m); fire(raw); };',
  '  ws.onmessage = fire;',
  '  ws.onclose = fire;',
  '  ws.onerror = fire;',
  '  __bs_conns.set(id, conn);',
  '  return id;',
  '}',
  'function __bs_ws_send(id, text) {',
  '  const c = __bs_conns.get(id);',
  '  if (!c || c.kind !== "ws") return;',
  '  if (c.sock.readyState === 1) c.sock.send(text); else c.queue.push(text);',
  '}',
  'function __bs_ws_close(id) {',
  '  const c = __bs_conns.get(id);',
  '  if (c && c.kind === "ws") { try { c.sock.close(); } catch (e) {} __bs_conns.delete(id); }',
  '}',
];

/**
 * JSON, optional/map/set, error and time runtime helpers emitted in every JavaScript backend module
 * (all modes: script, strict, web).
 */
const CORE_RUNTIME = [
  'function __bs_err_text(e) { return e && e.message !== undefined ? String(e.message) : String(e); }',
  'function __bs_date_text(ms) {',
  '  const d = new Date(ms);',
  '  if (isNaN(d.getTime())) return "";',
  '  return d.toISOString().slice(0, 19).replace("T", " ");',
  '}',
  'function __bs_json_parse(text) { try { return JSON.parse(text); } catch (e) { return null; } }',
  'function __bs_jtext(v) {',
  '  if (v === null || v === undefined) return "";',
  '  if (typeof v === "string") return v;',
  '  if (typeof v === "number" || typeof v === "boolean") return String(v);',
  '  return "";',
  '}',
  'function __bs_jnum(v) { return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : 0; }',
  'function __bs_jbool(v) { return v === true; }',
  'function __bs_jlen(v) {',
  '  if (Array.isArray(v)) return v.length;',
  '  if (v && typeof v === "object") return Object.keys(v).length;',
  '  return 0;',
  '}',
  'function __bs_jat(v, i) { return Array.isArray(v) && i >= 0 && i < v.length ? structuredClone(v[i]) : null; }',
  'function __bs_jfield(v, k) {',
  '  return v && typeof v === "object" && !Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, k) ? structuredClone(v[k]) : null;',
  '}',
  'function __bs_jhas(v, k) { return !!(v && typeof v === "object" && !Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, k)); }',
  'function __bs_jkeys(v) { return v && typeof v === "object" && !Array.isArray(v) ? Object.keys(v).sort() : []; }',
  'function __bs_jnull(v) { return v === null || v === undefined; }',
  'function __bs_jcanon(v) {',
  '  if (Array.isArray(v)) return v.map((x) => __bs_jcanon(x));',
  '  if (v && typeof v === "object") {',
  '    const o = {};',
  '    for (const k of Object.keys(v).sort()) o[k] = __bs_jcanon(v[k]);',
  '    return o;',
  '  }',
  '  return v;',
  '}',
  'function __bs_mget(m, k, copy) {',
  '  const v = m.get(k);',
  '  if (v === undefined) return null;',
  '  return copy ? structuredClone(v) : v;',
  '}',
  'function __bs_mkeys(m) { return Array.from(m.keys()).sort(); }',
  'function __bs_mvalues(m, copy) {',
  '  return __bs_mkeys(m).map((k) => { const v = m.get(k); return copy ? structuredClone(v) : v; });',
  '}',
  'function __bs_svalues(s) { return Array.from(s.values()).sort(); }',
  'function __bs_afind(a, f, copy) {',
  '  const v = a.find(f);',
  '  if (v === undefined) return null;',
  '  return copy ? structuredClone(v) : v;',
  '}',
  'function __bs_assert(c, m) { if (!c) throw new Error("assertion failed: " + m); }',
  'function __bs_assert_eq(a, b, m) {',
  '  if (a !== b) throw new Error("assertEq failed: " + m + " (got " + String(a) + ", expected " + String(b) + ")");',
  '}',
];

class JsGenerator {
  res: CheckResult;
  mainName: string;
  web: boolean;
  alwaysRunMain: boolean;
  testHarness: boolean;
  replStart: number | null;
  lines: string[] = [];
  indent = 0;

  constructor(res: CheckResult, options: JsOptions) {
    this.res = res;
    this.mainName = options.mainName ?? '__bs_main';
    this.web = options.web === true;
    this.alwaysRunMain = options.alwaysRunMain === true;
    this.testHarness = options.testHarness === true;
    this.replStart = options.replStart ?? null;
  }

  line(text: string): void {
    this.lines.push('  '.repeat(this.indent) + text);
  }

  /** Top-level let/const declarations become module-scope globals (assigned in order by main). */
  topLevelDecls(): Decl[] {
    const out: Decl[] = [];
    for (const s of this.res.topStmts) {
      if (s.kind === 'let' && s.decl) out.push(s.decl);
    }
    return out;
  }

  run(): string {
    this.line('// Generated by BloodScript v0.1 (JavaScript backend). Do not edit by hand.');
    this.line('');
    for (const imp of this.res.imports) {
      this.line(`import { ${imp.imported} as ${imp.blood} } from ${JSON.stringify(imp.jsSpecifier)};`);
    }
    if (this.res.imports.length > 0) this.line('');
    this.line('function __bs_parseInt(s) {');
    this.line('  const t = String(s).trim();');
    this.line('  if (!/^[+-]?\\d+$/.test(t)) return 0;');
    this.line('  const n = Number(t);');
    this.line('  return Number.isFinite(n) ? n : 0;');
    this.line('}');
    this.line('function __bs_parseFloat(s) {');
    this.line('  const t = String(s).trim();');
    this.line('  if (!/^[+-]?(\\d+\\.?\\d*|\\.\\d+)([eE][+-]?\\d+)?$/.test(t)) return 0;');
    this.line('  const n = Number(t);');
    this.line('  return Number.isFinite(n) ? n : 0;');
    this.line('}');
    this.lines.push(...CORE_RUNTIME);
    this.line('');

    if (this.web) {
      this.line('function __bs_el(id) {');
      this.line('  const el = document.getElementById(id);');
      this.line('  if (!el) throw new Error("BloodScript: no element with id \\"" + id + "\\"");');
      this.line('  return el;');
      this.line('}');
      this.lines.push(...WEB_RUNTIME);
      this.line('');
    }

    const globals = this.topLevelDecls();
    if (globals.length > 0) {
      this.line('// Module globals (BloodScript top-level variables; initialized in order by main).');
      const declKw = this.replStart !== null ? 'var' : 'let';
      for (const d of globals) this.line(`${declKw} ${d.blood};`);
      this.line('');
    }

    for (const fn of this.res.fns) this.emitFunction(fn);
    this.emitMain();

    if (this.replStart !== null) {
      this.line(`${this.mainName}();`);
      this.line('');
      return this.lines.join('\n') + '\n';
    }

    // Named exports for every BloodScript function and const (original names).
    const exportNames = [
      ...this.res.fns.map((fn) => `${fn.blood} as ${fn.name}`),
      ...globals.filter((d) => d.declKind === 'const').map((d) => `${d.blood} as ${d.name}`),
    ];
    if (exportNames.length > 0) {
      this.line(`export { ${exportNames.join(', ')} };`);
    }
    this.line(`export { ${this.mainName} };`);
    this.line('');
    if (this.testHarness) {
      this.emitTestRunner();
    } else if (this.alwaysRunMain) {
      this.line('// Browser apps: run the program body as soon as this module is evaluated.');
      this.line(`${this.mainName}();`);
    } else {
      this.line('// Run the program body only when this module is executed directly.');
      this.line('if (typeof process !== "undefined" && process.argv && process.argv[1]) {');
      this.indent++;
      this.line('const { pathToFileURL } = await import("node:url");');
      this.line(`if (import.meta.url === pathToFileURL(process.argv[1]).href) ${this.mainName}();`);
      this.indent--;
      this.line('}');
    }
    return this.lines.join('\n') + '\n';
  }

  emitTestRunner(): void {
    const tests = this.res.tests;
    this.line('function __bs_test_runner() {');
    this.indent++;
    this.line(`${this.mainName}();`);
    this.line('let __bs_pass = 0;');
    this.line('let __bs_fail = 0;');
    if (tests.length > 0) {
      this.line('const __bs_tests = [');
      this.indent++;
      for (const t of tests) this.line(`[${JSON.stringify(t.name)}, ${t.handler.blood}],`);
      this.indent--;
      this.line('];');
      this.line('for (let __bs_i = 0; __bs_i < __bs_tests.length; __bs_i++) {');
      this.indent++;
      this.line('const __bs_t = __bs_tests[__bs_i];');
      this.line('try {');
      this.indent++;
      this.line('__bs_t[1]();');
      this.line('__bs_pass += 1;');
      this.line('console.log("ok " + (__bs_i + 1) + " - " + __bs_t[0]);');
      this.indent--;
      this.line('} catch (__bs_e) {');
      this.indent++;
      this.line('__bs_fail += 1;');
      this.line('console.log("not ok " + (__bs_i + 1) + " - " + __bs_t[0] + ": " + __bs_err_text(__bs_e));');
      this.indent--;
      this.line('}');
      this.indent--;
      this.line('}');
    }
    this.line(`console.log("1..${tests.length}");`);
    this.line(`console.log("# tests ${tests.length}");`);
    this.line('console.log("# pass " + __bs_pass);');
    this.line('console.log("# fail " + __bs_fail);');
    this.line('if (__bs_fail > 0) process.exitCode = 1;');
    this.indent--;
    this.line('}');
    this.line('__bs_test_runner();');
  }

  emitFunction(fn: FnInfo): void {
    const params = fn.params.map((p) => p.blood).join(', ');
    this.line(`${fn.async ? 'async ' : ''}function ${fn.blood}(${params}) {`);
    this.indent++;
    for (const st of fn.body) this.emitStmt(st);
    this.indent--;
    this.line('}');
    this.line('');
  }

  emitMain(): void {
    this.line(`function ${this.mainName}() {`);
    this.indent++;
    const stmts = this.replStart !== null ? this.res.topStmts.slice(this.replStart) : this.res.topStmts;
    for (const st of stmts) {
      if (st.kind === 'let' && st.decl) {
        // Top-level declarations were hoisted to module globals; assign them here in source order.
        const init = st.init ? this.expr(st.init) : defaultJs(st.decl.type);
        this.line(`${st.decl.blood} = ${init};`);
      } else {
        this.emitStmt(st);
      }
    }
    this.indent--;
    this.line('}');
  }

  // ------------------------------------------------------------- statements

  emitStmt(s: Stmt): void {
    switch (s.kind) {
      case 'import':
        return;
      case 'let': {
        const decl = s.decl as Decl;
        const kw = decl.declKind === 'const' ? 'const' : 'let';
        const init = s.init ? this.expr(s.init) : defaultJs(decl.type);
        this.line(`${kw} ${decl.blood} = ${init};`);
        return;
      }
      case 'expr': {
        const t = s.expr.ty as Type | undefined;
        let code = this.exprEffect(s.expr);
        // Fire-and-forget async call in statement position: log rejections instead of leaving them unhandled.
        if (t && t.kind === 'promise') code = `__bs_bg(${code})`;
        this.line(`${code};`);
        return;
      }
      case 'block':
        this.line('{');
        this.indent++;
        for (const st of s.body) this.emitStmt(st);
        this.indent--;
        this.line('}');
        return;
      case 'if': {
        this.line(`if (${this.expr(s.test)}) {`);
        this.indent++;
        this.emitBody(s.consequent);
        this.indent--;
        if (!s.alternate) {
          this.line('}');
          return;
        }
        if (s.alternate.kind === 'if') {
          this.emitElseIf(s.alternate, '} else if');
          return;
        }
        this.line('} else {');
        this.indent++;
        this.emitBody(s.alternate);
        this.indent--;
        this.line('}');
        return;
      }
      case 'while':
        this.line(`while (${this.expr(s.test)}) {`);
        this.indent++;
        this.emitBody(s.body);
        this.indent--;
        this.line('}');
        return;
      case 'for': {
        const init = s.init
          ? s.init.kind === 'let'
            ? this.forInitLet(s.init)
            : this.exprEffect(s.init.expr)
          : '';
        const test = s.test ? this.expr(s.test) : '';
        const update = s.update ? this.exprEffect(s.update) : '';
        this.line(`for (${init}; ${test}; ${update}) {`);
        this.indent++;
        this.emitBody(s.body);
        this.indent--;
        this.line('}');
        return;
      }
      case 'forof': {
        const decl = s.decl as Decl;
        this.line(`for (const ${decl.blood} of ${this.expr(s.iterable)}) {`);
        this.indent++;
        this.emitBody(s.body);
        this.indent--;
        this.line('}');
        return;
      }
      case 'return':
        this.line(s.value ? `return ${this.expr(s.value)};` : 'return;');
        return;
      case 'break':
        this.line('break;');
        return;
      case 'continue':
        this.line('continue;');
        return;
      case 'switch': {
        this.line(`switch (${this.expr(s.disc)}) {`);
        for (const c of s.cases) {
          this.line(c.test ? `case ${this.expr(c.test)}:` : 'default:');
          this.indent++;
          this.line('{');
          this.indent++;
          for (const st of c.body) this.emitStmt(st);
          this.line('break;');
          this.indent--;
          this.line('}');
          this.indent--;
        }
        this.line('}');
        return;
      }
      case 'dowhile':
        this.line('do {');
        this.indent++;
        this.emitBody(s.body);
        this.indent--;
        this.line(`} while (${this.expr(s.test)});`);
        return;
      case 'throw':
        this.line(`throw new Error(${this.expr(s.value)});`);
        return;
      case 'try':
        this.line('try {');
        this.indent++;
        for (const st of s.body) this.emitStmt(st);
        this.indent--;
        this.line('} catch (__bs_err) {');
        this.indent++;
        if (s.catchDecl) this.line(`const ${s.catchDecl.blood} = __bs_err_text(__bs_err);`);
        for (const st of s.catchBody) this.emitStmt(st);
        this.indent--;
        this.line('}');
        return;
      case 'func':
        throw new Error('internal: function statement reached emitStmt');
    }
  }

  emitBody(s: Stmt): void {
    if (s.kind === 'block') {
      for (const st of s.body) this.emitStmt(st);
    } else {
      this.emitStmt(s);
    }
  }

  emitElseIf(s: Stmt & { kind: 'if' }, keyword: string): void {
    this.line(`${keyword} (${this.expr(s.test)}) {`);
    this.indent++;
    this.emitBody(s.consequent);
    this.indent--;
    if (!s.alternate) {
      this.line('}');
      return;
    }
    if (s.alternate.kind === 'if') {
      this.emitElseIf(s.alternate, '} else if');
      return;
    }
    this.line('} else {');
    this.indent++;
    this.emitBody(s.alternate);
    this.indent--;
    this.line('}');
  }

  forInitLet(s: Stmt & { kind: 'let' }): string {
    const decl = s.decl as Decl;
    const kw = decl.declKind === 'const' ? 'const' : 'let';
    const init = s.init ? this.expr(s.init) : defaultJs(decl.type);
    return `${kw} ${decl.blood} = ${init}`;
  }

  // ------------------------------------------------------------- lvalues

  receiver(e: Expr): string {
    if (e.kind === 'ident' || e.kind === 'member' || e.kind === 'index') return this.place(e);
    return this.expr(e);
  }

  place(e: Expr): string {
    switch (e.kind) {
      case 'ident':
        return (e.decl as Decl).blood;
      case 'member': {
        const ot = e.object.ty as Type | undefined;
        if (ot && ot.kind === 'element') {
          return `__bs_get(${this.expr(e.object)}, ${JSON.stringify(e.property)})`;
        }
        return `${this.place(e.object)}.${e.property}`;
      }
      case 'index':
        return `${this.receiver(e.object)}[${this.expr(e.index)}]`;
      default:
        throw new Error(`internal: invalid place expression ${e.kind}`);
    }
  }

  exprEffect(e: Expr): string {
    if (e.kind === 'assign') {
      const target = e.target.ty as Type;
      if (e.target.kind === 'member' && (e.target.object.ty as Type | undefined)?.kind === 'element') {
        return `__bs_setprop(${this.expr(e.target.object)}, ${JSON.stringify(e.target.property)}, ${this.expr(e.value)})`;
      }
      const lhs = this.place(e.target);
      const rhs = this.expr(e.value);
      if (e.op === '+' && target.kind === 'string') return `${lhs} = ${lhs} + ${rhs}`;
      return `${lhs} ${e.op} ${rhs}`;
    }
    if (e.kind === 'update') {
      const lhs = this.place(e.target);
      return e.prefix ? `${e.op}${lhs}` : `${lhs}${e.op}`;
    }
    return this.expr(e);
  }

  // ------------------------------------------------------------- expressions

  expr(e: Expr): string {
    switch (e.kind) {
      case 'number':
        return normalizeInt(e.value);
      case 'float':
        return e.value;
      case 'string':
        return JSON.stringify(e.value);
      case 'boolean':
        return e.value ? 'true' : 'false';
      case 'null':
        return 'null';
      case 'arrow': {
        const params = e.params.map((p) => (p.decl as Decl).blood).join(', ');
        if (e.exprBody) return `((${params}) => ${this.expr(e.exprBody)})`;
        const savedLines = this.lines;
        const savedIndent = this.indent;
        this.lines = [];
        this.indent = 1;
        for (const st of e.body) this.emitStmt(st);
        const bodyText = this.lines.join('\n');
        this.lines = savedLines;
        this.indent = savedIndent;
        return `((${params}) => {\n${bodyText}\n})`;
      }
      case 'template': {
        let out = '`';
        for (const p of e.parts) {
          if (typeof p === 'string') out += escapeTemplate(p);
          else out += `\${${this.expr(p)}}`;
        }
        return out + '`';
      }
      case 'ident': {
        const decl = e.decl as Decl;
        return isCopyType(decl.type) ? `structuredClone(${decl.blood})` : decl.blood;
      }
      case 'unary': {
        const inner = this.expr(e.expr);
        if (e.op === '!') return `(!${inner})`;
        if (e.op === '+') return `(+${inner})`;
        return `(-${inner})`;
      }
      case 'await':
        return `(await ${this.expr(e.expr)})`;
      case 'binary': {
        const left = this.expr(e.left);
        const right = this.expr(e.right);
        if (e.op === '??') {
          const wrapped = `(${left} ?? ${right})`;
          return isCopyType(e.ty as Type) ? `structuredClone(${wrapped})` : wrapped;
        }
        if ((e.op === '==' || e.op === '!=') && (e.left.kind === 'null' || e.right.kind === 'null')) {
          return `(${left} ${e.op === '==' ? '===' : '!=='} ${right})`;
        }
        if (e.op === '/' && (e.ty as Type).kind === 'number') {
          return `Math.trunc(${left} / ${right})`;
        }
        if (e.op === '==' || e.op === '!=') {
          return `(${left} ${e.op === '==' ? '===' : '!=='} ${right})`;
        }
        return `(${left} ${e.op} ${right})`;
      }
      case 'logical':
        return `(${this.expr(e.left)} ${e.op} ${this.expr(e.right)})`;
      case 'cond':
        return `(${this.expr(e.test)} ? ${this.expr(e.consequent)} : ${this.expr(e.alternate)})`;
      case 'call': {
        if (e.builtin === 'console.log') {
          return `console.log(${e.args.map((a) => this.expr(a)).join(', ')})`;
        }
        if (e.builtin === 'array.push') {
          const recv = e.callee.kind === 'member' ? e.callee.object : e.callee;
          return `${this.place(recv)}.push(${this.expr(e.args[0])})`;
        }
        if (e.builtin === 'array') return this.arrayBuiltin(e);
        if (e.builtin === 'map' || e.builtin === 'set') return this.mapSetBuiltin(e);
        if (e.builtin === 'dom') {
          return this.domCall(e);
        }
        if (e.builtin === 'element') {
          return this.elementCall(e);
        }
        if (e.builtin === 'event') {
          return this.eventCall(e);
        }
        if (e.builtin === 'web') {
          return this.webCall(e);
        }
        if (e.builtin === 'json') {
          return this.jsonCall(e);
        }
        if (e.builtin === 'array.join') {
          const recv = e.callee.kind === 'member' ? e.callee.object : e.callee;
          return `${this.receiver(recv)}.join(${this.expr(e.args[0])})`;
        }
        if (e.builtin === 'string') {
          return this.stringMethod(e);
        }
        if (e.builtin === 'math') {
          return `Math.${e.webProp}(${e.args.map((a) => this.expr(a)).join(', ')})`;
        }
        if (e.builtin === 'global') {
          if (e.webProp === 'jsonString') return `JSON.stringify(${this.expr(e.args[0])})`;
          if (e.webProp === 'nowMs') return 'Date.now()';
          if (e.webProp === 'dateText') return `__bs_date_text(${this.expr(e.args[0])})`;
          const helper = e.webProp === 'parseInt' ? '__bs_parseInt' : '__bs_parseFloat';
          return `${helper}(${this.expr(e.args[0])})`;
        }
        if (e.builtin === 'test') {
          if (e.webProp === 'test') return 'undefined';
          const args = e.args.map((a) => this.expr(a)).join(', ');
          return e.webProp === 'assertEq' ? `__bs_assert_eq(${args})` : `__bs_assert(${args})`;
        }
        if (!e.fn && e.callee.kind === 'ident') {
          // Calling a function-typed variable or parameter.
          return `${this.expr(e.callee)}(${e.args.map((a) => this.expr(a)).join(', ')})`;
        }
        const fn = e.fn as FnInfo;
        return `${fn.blood}(${e.args.map((a) => this.expr(a)).join(', ')})`;
      }
      case 'member': {
        const ot = e.object.ty as Type;
        if (ot.kind === 'event') {
          return `${this.expr(e.object)}.${e.property}`;
        }
        if (ot.kind === 'element') {
          return `__bs_get(${this.expr(e.object)}, ${JSON.stringify(e.property)})`;
        }
        if ((ot.kind === 'array' || ot.kind === 'string') && e.property === 'length') {
          return `${this.receiver(e.object)}.length`;
        }
        if ((ot.kind === 'map' || ot.kind === 'set') && e.property === 'size') {
          return `${this.receiver(e.object)}.size`;
        }
        const access = `${this.receiver(e.object)}.${e.property}`;
        return isCopyType(e.ty as Type) ? `structuredClone(${access})` : access;
      }
      case 'index': {
        const access = `${this.receiver(e.object)}[${this.expr(e.index)}]`;
        return isCopyType(e.ty as Type) ? `structuredClone(${access})` : access;
      }
      case 'array':
        return `[${e.elements.map((el) => this.expr(el)).join(', ')}]`;
      case 'object': {
        const obj = e.obj as ObjectInfo;
        const byName = new Map<string, Expr>();
        for (const f of e.fields) byName.set(f.name, f.value);
        const parts = obj.fields.map((f) => `${JSON.stringify(f.name)}: ${this.expr(byName.get(f.name) as Expr)}`);
        return `{ ${parts.join(', ')} }`;
      }
      case 'assign':
      case 'update':
        throw new Error(`internal: ${e.kind} expression used as a value`);
    }
  }

  /** Phase 13 array methods on the JS backend (native JS array methods). */
  arrayBuiltin(e: Expr & { kind: 'call' }): string {
    const recvExpr = e.callee.kind === 'member' ? e.callee.object : e.callee;
    const r = this.receiver(recvExpr);
    const a = e.args.map((x) => this.expr(x));
    const recvTy = recvExpr.ty as Type;
    const elem = recvTy.kind === 'array' ? recvTy.elem : undefined;
    const copy = elem ? isCopyType(elem) : false;
    const cloneResult = (code: string): string => (copy ? `(${code}).map((__bs_v) => structuredClone(__bs_v))` : code);
    switch (e.webProp) {
      case 'pop': return `${r}.pop() ?? null`;
      case 'shift': return `${r}.shift() ?? null`;
      case 'unshift': return `${r}.unshift(${a[0]})`;
      case 'reverse': return `${r}.reverse()`;
      case 'slice': return cloneResult(`${r}.slice(${a.join(', ')})`);
      case 'concat': return cloneResult(`${r}.concat(${a[0]})`);
      case 'indexOf': return `${r}.indexOf(${a[0]})`;
      case 'includes': return `${r}.includes(${a[0]})`;
      case 'map': return `${r}.map(${a[0]})`;
      case 'filter': return `${r}.filter(${a[0]})`;
      case 'forEach': return `${r}.forEach(${a[0]})`;
      case 'reduce': return `${r}.reduce(${a[0]}, ${a[1]})`;
      case 'some': return `${r}.some(${a[0]})`;
      case 'every': return `${r}.every(${a[0]})`;
      case 'find': return `__bs_afind(${r}, ${a[0]}, ${copy ? 'true' : 'false'})`;
      case 'findIndex': return `${r}.findIndex(${a[0]})`;
      case 'sort':
        return a.length > 0
          ? `${r}.sort(${a[0]})`
          : `${r}.sort((__bs_a, __bs_b) => (__bs_a < __bs_b ? -1 : (__bs_a > __bs_b ? 1 : 0)))`;
      default: throw new Error(`internal: unknown array method '${e.webProp}'`);
    }
  }

  /** Map/Set built-ins on the JS backend. */
  mapSetBuiltin(e: Expr & { kind: 'call' }): string {
    const prop = e.webProp ?? '';
    if (prop === 'new') return e.builtin === 'map' ? 'new Map()' : 'new Set()';
    const recvExpr = e.callee.kind === 'member' ? e.callee.object : e.callee;
    const r = this.receiver(recvExpr);
    const a = e.args.map((x) => this.expr(x));
    const recvTy = recvExpr.ty as Type;
    if (e.builtin === 'map' && recvTy.kind === 'map') {
      const copy = isCopyType(recvTy.value);
      switch (prop) {
        case 'get': return `__bs_mget(${r}, ${a[0]}, ${copy ? 'true' : 'false'})`;
        case 'set': return `${r}.set(${a[0]}, ${a[1]})`;
        case 'has': return `${r}.has(${a[0]})`;
        case 'delete': return `${r}.delete(${a[0]})`;
        case 'clear': return `${r}.clear()`;
        case 'keys': return `__bs_mkeys(${r})`;
        case 'values': return `__bs_mvalues(${r}, ${copy ? 'true' : 'false'})`;
        default: throw new Error(`internal: unknown Map method '${prop}'`);
      }
    }
    switch (prop) {
      case 'add': return `${r}.add(${a[0]})`;
      case 'has': return `${r}.has(${a[0]})`;
      case 'delete': return `${r}.delete(${a[0]})`;
      case 'clear': return `${r}.clear()`;
      case 'values': return `__bs_svalues(${r})`;
      default: throw new Error(`internal: unknown Set method '${prop}'`);
    }
  }

  stringMethod(e: Expr & { kind: 'call' }): string {
    const recvExpr = e.callee.kind === 'member' ? e.callee.object : e.callee;
    const r = this.receiver(recvExpr);
    const a = e.args.map((x) => this.expr(x));
    switch (e.webProp) {
      case 'trim': return `${r}.trim()`;
      case 'trimStart': return `${r}.trimStart()`;
      case 'trimEnd': return `${r}.trimEnd()`;
      case 'startsWith': return `${r}.startsWith(${a[0]})`;
      case 'endsWith': return `${r}.endsWith(${a[0]})`;
      case 'contains': return `${r}.includes(${a[0]})`;
      case 'indexOf': return `${r}.indexOf(${a[0]})`;
      case 'replace': return `${r}.replaceAll(${a[0]}, ${a[1]})`;
      case 'split': return `${r}.split(${a[0]})`;
      case 'slice': return `${r}.slice(${a.join(', ')})`;
      case 'charAt': return `${r}.charAt(${a[0]})`;
      case 'repeat': return `${r}.repeat(${a[0]})`;
      case 'padStart': return `${r}.padStart(${a[0]}, ${a[1]})`;
      case 'padEnd': return `${r}.padEnd(${a[0]}, ${a[1]})`;
      case 'toUpperCase': return `${r}.toUpperCase()`;
      case 'toLowerCase': return `${r}.toLowerCase()`;
      default: throw new Error(`internal: unknown string method '${e.webProp}'`);
    }
  }

  /** Emits a dom.* built-in call (id-based DOM helpers and element-handle helpers). */
  domCall(e: Expr & { kind: 'call' }): string {
    if (e.webProp === 'on') {
      const id = this.expr(e.args[0]);
      const ev = this.expr(e.args[1]);
      const fn = e.handler as FnInfo;
      const withEvent = e.withEvent === true;
      if (!withEvent && !fn.async) {
        return `__bs_el(${id}).addEventListener(${ev}, ${fn.blood})`;
      }
      const call = withEvent ? `${fn.blood}(__bs_ev(__bs_raw))` : `${fn.blood}()`;
      const wrapped = fn.async ? `__bs_bg(${call})` : call;
      return `__bs_el(${id}).addEventListener(${ev}, (__bs_raw) => ${wrapped})`;
    }
    const A = e.args.map((a) => this.expr(a));
    const el = (i: number) => `__bs_el(${A[i]})`;
    switch (e.webProp) {
      case 'setText': return `(${el(0)}.textContent = ${A[1]})`;
      case 'getText': return `(${el(0)}.textContent ?? "")`;
      case 'setHtml': return `(${el(0)}.innerHTML = ${A[1]})`;
      case 'setValue': return `(${el(0)}.value = ${A[1]})`;
      case 'getValue': return `String(${el(0)}.value ?? "")`;
      case 'setChecked': return `(${el(0)}.checked = ${A[1]})`;
      case 'isChecked': return `Boolean(${el(0)}.checked)`;
      case 'addClass': return `${el(0)}.classList.add(${A[1]})`;
      case 'removeClass': return `${el(0)}.classList.remove(${A[1]})`;
      case 'toggleClass': return `${el(0)}.classList.toggle(${A[1]})`;
      case 'hasClass': return `${el(0)}.classList.contains(${A[1]})`;
      case 'setStyle': return `${el(0)}.style.setProperty(${A[1]}, ${A[2]})`;
      case 'show': return `(${el(0)}.style.display = "")`;
      case 'hide': return `(${el(0)}.style.display = "none")`;
      case 'setAttr': return `${el(0)}.setAttribute(${A[1]}, ${A[2]})`;
      case 'getAttr': return `(${el(0)}.getAttribute(${A[1]}) ?? "")`;
      // Element handles
      case 'find': return `__bs_q(${A[0]})`;
      case 'findAll': return `__bs_qa(${A[0]})`;
      case 'create': return `__bs_create(${A[0]})`;
      case 'append': return `__bs_append(${A[0]}, ${A[1]})`;
      case 'remove': return `__bs_remove_el(${A[0]})`;
      case 'clear': return `__bs_clear_el(${A[0]})`;
      case 'textOf': return `__bs_get(${A[0]}, "text")`;
      case 'text': return `__bs_setprop(${A[0]}, "text", ${A[1]})`;
      case 'htmlOf': return `__bs_get(${A[0]}, "html")`;
      case 'setHtmlOf': return `__bs_setprop(${A[0]}, "html", ${A[1]})`;
      case 'valueOf': return `__bs_get(${A[0]}, "value")`;
      case 'setValueOf': return `__bs_setprop(${A[0]}, "value", ${A[1]})`;
      case 'checkedOf': return `__bs_get(${A[0]}, "checked")`;
      case 'setCheckedOf': return `__bs_setprop(${A[0]}, "checked", ${A[1]})`;
      case 'attrOf': return `__bs_attr(${A[0]}, ${A[1]})`;
      case 'setAttrOf': return `__bs_setattr(${A[0]}, ${A[1]}, ${A[2]})`;
      case 'addClassOf': return `__bs_class(${A[0]}, ${A[1]}, "add")`;
      case 'removeClassOf': return `__bs_class(${A[0]}, ${A[1]}, "remove")`;
      case 'toggleClassOf': return `__bs_class(${A[0]}, ${A[1]}, "toggle")`;
      case 'hasClassOf': return `__bs_class(${A[0]}, ${A[1]}, "has")`;
      case 'showOf': return `__bs_show_el(${A[0]})`;
      case 'hideOf': return `__bs_hide_el(${A[0]})`;
      default: throw new Error(`internal: unknown dom call '${e.webProp}'`);
    }
  }

  /** Emits a method call on an Element handle (`el.append(child)`, `el.text = ...` uses __bs_setprop). */
  elementCall(e: Expr & { kind: 'call' }): string {
    const member = e.callee as Expr & { kind: 'member' };
    const obj = this.expr(member.object);
    if (e.webProp === 'on') {
      const ev = this.expr(e.args[0]);
      const fn = e.handler as FnInfo;
      return `__bs_on(${obj}, ${ev}, ${fn.blood}, ${e.withEvent === true ? 'true' : 'false'}, ${fn.async ? 'true' : 'false'})`;
    }
    const A = e.args.map((a) => this.expr(a));
    switch (e.webProp) {
      case 'append': return `__bs_append(${obj}, ${A[0]})`;
      case 'remove': return `__bs_remove_el(${obj})`;
      case 'clear': return `__bs_clear_el(${obj})`;
      case 'addClass': return `__bs_class(${obj}, ${A[0]}, "add")`;
      case 'removeClass': return `__bs_class(${obj}, ${A[0]}, "remove")`;
      case 'toggleClass': return `__bs_class(${obj}, ${A[0]}, "toggle")`;
      case 'hasClass': return `__bs_class(${obj}, ${A[0]}, "has")`;
      case 'attr': return `__bs_attr(${obj}, ${A[0]})`;
      case 'setAttr': return `__bs_setattr(${obj}, ${A[0]}, ${A[1]})`;
      case 'show': return `__bs_show_el(${obj})`;
      case 'hide': return `__bs_hide_el(${obj})`;
      default: throw new Error(`internal: unknown element method '${e.webProp}'`);
    }
  }

  eventCall(e: Expr & { kind: 'call' }): string {
    const member = e.callee as Expr & { kind: 'member' };
    const obj = this.expr(member.object);
    return e.webProp === 'preventDefault' ? `__bs_prevent(${obj})` : `__bs_stop(${obj})`;
  }

  jsonCall(e: Expr & { kind: 'call' }): string {
    const A = e.args.map((a) => this.expr(a));
    switch (e.webProp) {
      case 'parse': return `__bs_json_parse(${A[0]})`;
      case 'stringify': return `JSON.stringify(__bs_jcanon(${A[0]}))`;
      case 'jsonText': return `__bs_jtext(${A[0]})`;
      case 'jsonNumber': return `__bs_jnum(${A[0]})`;
      case 'jsonBool': return `__bs_jbool(${A[0]})`;
      case 'jsonLength': return `__bs_jlen(${A[0]})`;
      case 'jsonAt': return `__bs_jat(${A[0]}, ${A[1]})`;
      case 'jsonField': return `__bs_jfield(${A[0]}, ${A[1]})`;
      case 'jsonHas': return `__bs_jhas(${A[0]}, ${A[1]})`;
      case 'jsonKeys': return `__bs_jkeys(${A[0]})`;
      case 'jsonIsNull': return `__bs_jnull(${A[0]})`;
      default: throw new Error(`internal: unknown JSON call '${e.webProp}'`);
    }
  }

  /** Emits a web-mode global built-in (fetch, timers, storage, router, SSE/WebSocket, JSON accessors). */
  webCall(e: Expr & { kind: 'call' }): string {
    const prop = e.webProp ?? '';
    if (prop === 'fetch') {
      const A = e.args.map((a) => this.expr(a));
      return A.length === 1 ? `__bs_fetch(${A[0]})` : `__bs_request(${A[0]}, ${A[1]}, ${A[2]}, ${A[3]})`;
    }
    if (prop === 'setTimeout' || prop === 'setInterval') {
      const ms = this.expr(e.args[0]);
      const fn = e.handler as FnInfo;
      return `${prop}(() => __bs_bg(${fn.blood}()), ${ms})`;
    }
    if (prop === 'onHashChange' || prop === 'onPopState') {
      const fn = e.handler as FnInfo;
      const helper = prop === 'onHashChange' ? '__bs_on_hash' : '__bs_on_pop';
      return `${helper}(${fn.blood}, ${e.withEvent === true ? 'true' : 'false'}, ${fn.async ? 'true' : 'false'})`;
    }
    if (prop === 'sseOpen' || prop === 'wsOpen') {
      const url = this.expr(e.args[0]);
      const fn = e.handler as FnInfo;
      const helper = prop === 'sseOpen' ? '__bs_sse_open' : '__bs_ws_open';
      return `${helper}(${url}, ${fn.blood}, ${e.withEvent === true ? 'true' : 'false'}, ${fn.async ? 'true' : 'false'})`;
    }
    const A = e.args.map((a) => this.expr(a));
    switch (prop) {
      case 'clearTimeout': return `clearTimeout(${A[0]})`;
      case 'clearInterval': return `clearInterval(${A[0]})`;
      case 'localStorageGet': return `__bs_ls_get(${A[0]})`;
      case 'localStorageSet': return `__bs_ls_set(${A[0]}, ${A[1]})`;
      case 'localStorageRemove': return `__bs_ls_remove(${A[0]})`;
      case 'sessionStorageGet': return `__bs_ss_get(${A[0]})`;
      case 'sessionStorageSet': return `__bs_ss_set(${A[0]}, ${A[1]})`;
      case 'sessionStorageRemove': return `__bs_ss_remove(${A[0]})`;
      case 'hashGet': return '__bs_hash_get()';
      case 'hashSet': return `__bs_hash_set(${A[0]})`;
      case 'pathGet': return '__bs_path_get()';
      case 'pushPath': return `__bs_push_path(${A[0]})`;
      case 'replacePath': return `__bs_replace_path(${A[0]})`;
      case 'sseClose': return `__bs_sse_close(${A[0]})`;
      case 'wsSend': return `__bs_ws_send(${A[0]}, ${A[1]})`;
      case 'wsClose': return `__bs_ws_close(${A[0]})`;
      case 'jsonText': return `__bs_jtext(${A[0]})`;
      case 'jsonNumber': return `__bs_jnum(${A[0]})`;
      case 'jsonBool': return `__bs_jbool(${A[0]})`;
      case 'jsonLength': return `__bs_jlen(${A[0]})`;
      case 'jsonAt': return `__bs_jat(${A[0]}, ${A[1]})`;
      case 'jsonField': return `__bs_jfield(${A[0]}, ${A[1]})`;
      case 'jsonHas': return `__bs_jhas(${A[0]}, ${A[1]})`;
      case 'jsonKeys': return `__bs_jkeys(${A[0]})`;
      case 'jsonIsNull': return `__bs_jnull(${A[0]})`;
      default: throw new Error(`internal: unknown web builtin '${prop}'`);
    }
  }
}

function normalizeInt(value: string): string {
  const stripped = value.replace(/^0+(?=\d)/, '');
  return stripped.length === 0 ? '0' : stripped;
}

function escapeTemplate(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') out += '\\\\';
    else if (ch === '`') out += '\\`';
    else if (ch === '$' && s[i + 1] === '{') out += '\\$';
    else out += ch;
  }
  return out;
}
