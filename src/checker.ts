import fs from 'node:fs';
import path from 'node:path';
import { CompileError, type Diagnostic, type Pos } from './diagnostics.ts';
import type {
  Decl,
  Expr,
  FnInfo,
  ObjectField,
  ObjectInfo,
  Program,
  Stmt,
  Type,
  TypeNode,
} from './ast.ts';
import { primType, typeKey, typeToString } from './ast.ts';
import { compileTemplate } from './template.ts';
import { resolvePagePath } from './bhtml.ts';

export interface MainInfo {
  usesStdio: boolean;
  directStdio: boolean;
  calls: Set<string>;
}

/** One imported web-module binding (used by the JS backend to emit the ES import statement). */
export interface WebImportBinding {
  /** Module specifier to import from in the generated JavaScript, e.g. "./lib/format.js". */
  jsSpecifier: string;
  /** Name exported by the other module. */
  imported: string;
  /** Local name in this module. */
  local: string;
  /** Generated JS binding (always-stable alias, e.g. __imp1_plural). */
  blood: string;
  pos: Pos;
}

export interface ImportedFunctionSig {
  params: Type[];
  returnType: Type;
  async: boolean;
}

export type ImportResolution =
  | {
      ok: true;
      jsSpecifier: string;
      functions: Record<string, ImportedFunctionSig>;
      consts: Record<string, Type>;
    }
  | { ok: false; errors: string[] };

export type ImportResolver = (specifier: string, pos: Pos) => ImportResolution;

export interface TestInfo {
  name: string;
  handler: FnInfo;
  pos: Pos;
}

export interface CheckResult {
  fns: FnInfo[];
  fnMap: Map<string, FnInfo>;
  main: MainInfo;
  topStmts: Stmt[];
  objects: ObjectInfo[];
  /** Imported bindings (web modules only), in source order. */
  imports: WebImportBinding[];
  /** Tests registered with test("name", handler) in test mode. */
  tests: TestInfo[];
}

export function mangle(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/g, (ch) => (ch === '$' ? '_s_' : '_'));
}

export function fieldBlood(name: string): string {
  return `f_${mangle(name)}`;
}

const ERROR_TYPE: Type = primType('number');

/** Display name for diagnostics: strips bundler module prefixes (`__mod1_add` -> `add`). */
function fnLabel(name: string): string {
  return name.replace(/^__mod\d+_/, '');
}

export interface CheckOptions {
  /** Web mode: top-level variables become module globals visible in functions, and the dom.* API is enabled. */
  web?: boolean;
  /** Server mode (set to the entry file's directory): globals + route/listen/static/render/req/res built-ins; templates load relative to it. */
  serverBaseDir?: string;
  /** Web modules: resolves `import { ... } from "specifier"` (file-based compiles provide this). */
  resolveImport?: ImportResolver;
  /** Test mode (`bloodscript test`): enables the `test`, `assert` and `assertEq` built-ins. */
  test?: boolean;
}

export function check(program: Program, options: CheckOptions = {}): CheckResult {
  return new Checker(options.web === true, options.serverBaseDir ?? null, options.resolveImport ?? null, options.test === true).run(program);
}

const SERVER_ONLY_HINT = (name: string): string =>
  `'${name}' is a server-mode built-in and is only available when compiling a server (bloodscript serve or build --target server)`;
const REQ_HINT = "'req' is only available in server mode (bloodscript serve or build --target server)";
const RES_HINT = "'res' is only available in server mode (bloodscript serve or build --target server)";

const REQ_FUNCS: Record<string, number> = {
  method: 0,
  path: 0,
  body: 0,
  query: 1,
  param: 1,
  header: 1,
  form: 1,
  cookie: 1,
  json: 1,
  file: 1,
  fileName: 1,
  fileType: 1,
};

/** Server built-ins with fixed argument types and a fixed return type. */
const SERVER_GLOBAL_FUNCS: Record<string, { args: ('string' | 'number' | 'boolean' | 'bytes')[]; ret: 'string' | 'number' | 'boolean' | 'void' | 'bytes' }> = {
  env: { args: ['string'], ret: 'string' },
  fileReadBytes: { args: ['string'], ret: 'bytes' },
  fileWriteBytes: { args: ['string', 'bytes'], ret: 'boolean' },
  bytesLen: { args: ['bytes'], ret: 'number' },
  bytesAt: { args: ['bytes', 'number'], ret: 'number' },
  bytesToText: { args: ['bytes'], ret: 'string' },
  bytesFromText: { args: ['string'], ret: 'bytes' },
  bytesBase64: { args: ['bytes'], ret: 'string' },
  hashPassword: { args: ['string'], ret: 'string' },
  verifyPassword: { args: ['string', 'string'], ret: 'boolean' },
  csrfToken: { args: [], ret: 'string' },
  csrfCheck: { args: ['string'], ret: 'boolean' },
};

const SERVER_GLOBAL_NAMES = [
  'route', 'listen', 'static', 'render', 'page', 'fileRead', 'fileWrite',
  'dbOpen', 'dbExec', 'dbQuery', 'dbScript',
  '__bs_bhtml_raw', '__bs_bhtml_esc',
  ...Object.keys(SERVER_GLOBAL_FUNCS),
];

const RES_FUNCS: Record<string, ('string' | 'number')[]> = {
  status: ['number'],
  header: ['string', 'string'],
  cookie: ['string', 'string'],
  clearCookie: ['string'],
  html: ['string'],
  text: ['string'],
  json: ['string'],
  redirect: ['string'],
};

type DomArgKind = 'string' | 'boolean' | 'number' | 'element' | 'element[]';
type DomRetKind = 'void' | 'string' | 'boolean' | 'number' | 'element' | 'element[]';

/** Web-only DOM built-ins: parameter kinds and return kind. */
const DOM_FUNCS: Record<string, { params: DomArgKind[]; ret: DomRetKind }> = {
  setText: { params: ['string', 'string'], ret: 'void' },
  getText: { params: ['string'], ret: 'string' },
  setHtml: { params: ['string', 'string'], ret: 'void' },
  setValue: { params: ['string', 'string'], ret: 'void' },
  getValue: { params: ['string'], ret: 'string' },
  setChecked: { params: ['string', 'boolean'], ret: 'void' },
  isChecked: { params: ['string'], ret: 'boolean' },
  addClass: { params: ['string', 'string'], ret: 'void' },
  removeClass: { params: ['string', 'string'], ret: 'void' },
  toggleClass: { params: ['string', 'string'], ret: 'boolean' },
  hasClass: { params: ['string', 'string'], ret: 'boolean' },
  setStyle: { params: ['string', 'string', 'string'], ret: 'void' },
  show: { params: ['string'], ret: 'void' },
  hide: { params: ['string'], ret: 'void' },
  setAttr: { params: ['string', 'string', 'string'], ret: 'void' },
  getAttr: { params: ['string', 'string'], ret: 'string' },
  // Element handles: query / create / compose / mutate (returned values are opaque `Element` values).
  find: { params: ['string'], ret: 'element' },
  findAll: { params: ['string'], ret: 'element[]' },
  create: { params: ['string'], ret: 'element' },
  append: { params: ['element', 'element'], ret: 'void' },
  remove: { params: ['element'], ret: 'void' },
  clear: { params: ['element'], ret: 'void' },
  textOf: { params: ['element'], ret: 'string' },
  text: { params: ['element', 'string'], ret: 'void' },
  htmlOf: { params: ['element'], ret: 'string' },
  setHtmlOf: { params: ['element', 'string'], ret: 'void' },
  valueOf: { params: ['element'], ret: 'string' },
  setValueOf: { params: ['element', 'string'], ret: 'void' },
  checkedOf: { params: ['element'], ret: 'boolean' },
  setCheckedOf: { params: ['element', 'boolean'], ret: 'void' },
  attrOf: { params: ['element', 'string'], ret: 'string' },
  setAttrOf: { params: ['element', 'string', 'string'], ret: 'void' },
  addClassOf: { params: ['element', 'string'], ret: 'void' },
  removeClassOf: { params: ['element', 'string'], ret: 'void' },
  toggleClassOf: { params: ['element', 'string'], ret: 'boolean' },
  hasClassOf: { params: ['element', 'string'], ret: 'boolean' },
  showOf: { params: ['element'], ret: 'void' },
  hideOf: { params: ['element'], ret: 'void' },
};

/** The normalized event object passed to `(event: Event)` handlers. */
const EVENT_FIELDS: Record<string, 'string' | 'boolean' | 'number'> = {
  type: 'string',
  key: 'string',
  targetId: 'string',
  value: 'string',
  data: 'string',
  checked: 'boolean',
  shiftKey: 'boolean',
  ctrlKey: 'boolean',
  altKey: 'boolean',
  metaKey: 'boolean',
  clientX: 'number',
  clientY: 'number',
  button: 'number',
};

/** Readable (and for text/html/value/checked/id/hidden: writable) properties of an Element handle. */
const ELEMENT_PROPS: Record<string, 'string' | 'boolean'> = {
  text: 'string',
  html: 'string',
  value: 'string',
  checked: 'boolean',
  id: 'string',
  hidden: 'boolean',
};

/** Methods callable on an Element handle: name -> [parameter kinds, return kind]. */
const ELEMENT_METHODS: Record<string, { params: ('string' | 'element')[]; ret: 'void' | 'boolean' | 'string' }> = {
  append: { params: ['element'], ret: 'void' },
  remove: { params: [], ret: 'void' },
  clear: { params: [], ret: 'void' },
  addClass: { params: ['string'], ret: 'void' },
  removeClass: { params: ['string'], ret: 'void' },
  toggleClass: { params: ['string'], ret: 'boolean' },
  hasClass: { params: ['string'], ret: 'boolean' },
  attr: { params: ['string'], ret: 'string' },
  setAttr: { params: ['string', 'string'], ret: 'void' },
  show: { params: [], ret: 'void' },
  hide: { params: [], ret: 'void' },
};

/** Plain web-mode global built-ins: parameter types and return type ('json', 'element[]' allowed). */
const WEB_GLOBALS: Record<string, { args: ('string' | 'number' | 'json')[]; ret: 'void' | 'string' | 'number' | 'boolean' | 'json' | 'string[]' }> = {
  localStorageGet: { args: ['string'], ret: 'string' },
  localStorageSet: { args: ['string', 'string'], ret: 'void' },
  localStorageRemove: { args: ['string'], ret: 'void' },
  sessionStorageGet: { args: ['string'], ret: 'string' },
  sessionStorageSet: { args: ['string', 'string'], ret: 'void' },
  sessionStorageRemove: { args: ['string'], ret: 'void' },
  hashGet: { args: [], ret: 'string' },
  hashSet: { args: ['string'], ret: 'void' },
  pathGet: { args: [], ret: 'string' },
  pushPath: { args: ['string'], ret: 'void' },
  replacePath: { args: ['string'], ret: 'void' },
  clearTimeout: { args: ['number'], ret: 'void' },
  clearInterval: { args: ['number'], ret: 'void' },
  sseClose: { args: ['number'], ret: 'void' },
  wsSend: { args: ['number', 'string'], ret: 'void' },
  wsClose: { args: ['number'], ret: 'void' },
};

/** JSON accessors available in every mode (builtins handled by every backend). */
const JSON_ACCESSORS: Record<string, { args: ('json' | 'number' | 'string')[]; ret: 'string' | 'number' | 'boolean' | 'json' | 'string[]' }> = {
  jsonText: { args: ['json'], ret: 'string' },
  jsonNumber: { args: ['json'], ret: 'number' },
  jsonBool: { args: ['json'], ret: 'boolean' },
  jsonLength: { args: ['json'], ret: 'number' },
  jsonAt: { args: ['json', 'number'], ret: 'json' },
  jsonField: { args: ['json', 'string'], ret: 'json' },
  jsonHas: { args: ['json', 'string'], ret: 'boolean' },
  jsonKeys: { args: ['json'], ret: 'string[]' },
  jsonIsNull: { args: ['json'], ret: 'boolean' },
};

/** Web-mode global built-ins with custom checks (handlers / fetch overloads). */
const WEB_HANDLER_GLOBALS = ['fetch', 'setTimeout', 'setInterval', 'onHashChange', 'onPopState', 'sseOpen', 'wsOpen'];

export const WEB_API_HINT = "'dom' is a web API and is only available when compiling for the web (bloodscript dev, bloodscript web build, or build --target js)";
const WEB_MODE_HINT = (name: string): string =>
  `'${name}' is a web API and is only available when compiling for the web with the JavaScript backend (bloodscript dev, bloodscript web build, or build --target js)`;

class Checker {
  web: boolean;
  server: boolean;
  serverBaseDir: string | null;
  dbPath: string | null = null;
  firstDbUsePos: Pos | null = null;
  diags: Diagnostic[] = [];
  objects: ObjectInfo[] = [];
  objectMap = new Map<string, ObjectInfo>();
  fns: FnInfo[] = [];
  fnMap = new Map<string, FnInfo>();
  nextDeclId = 1;
  scopes: Map<string, Decl>[] = [];
  currentFn: FnInfo | null = null;
  loopDepth = 0;
  effectAllowed = false;
  topDirectStdio = false;
  topCalls = new Set<string>();
  topVarNames = new Set<string>();
  resolveImport: ImportResolver | null;
  importFns = new Map<string, FnInfo>();
  webImports: WebImportBinding[] = [];
  importCounter = 0;
  /** Narrowed types for optional variables inside `if (x != null)` / else of `if (x == null)`. */
  narrowings = new Map<number, Type>();
  /** Enclosing breakable targets: 'loop' or 'switch' (break targets the nearest; continue only loops). */
  breakables: ('loop' | 'switch')[] = [];
  testMode: boolean;
  tests: TestInfo[] = [];

  constructor(web: boolean, serverBaseDir: string | null, resolveImport: ImportResolver | null = null, testMode = false) {
    this.web = web;
    this.serverBaseDir = serverBaseDir;
    this.server = serverBaseDir !== null;
    this.resolveImport = resolveImport;
    this.testMode = testMode;
  }

  error(pos: Pos, message: string): void {
    this.diags.push({ line: pos.line, col: pos.col, message });
  }

  run(program: Program): CheckResult {
    // Imports are hoisted: resolve them first so imported names are in scope for the whole module.
    this.scopes = [new Map()];
    for (const s of program.body) {
      if (s.kind === 'import') this.processImport(s);
    }
    const topStmts: Stmt[] = [];
    for (const s of program.body) {
      if (s.kind === 'import') continue;
      if (s.kind === 'func') {
        this.registerFn(s);
      } else {
        topStmts.push(s);
        if (s.kind === 'let') this.topVarNames.add(s.name);
      }
    }

    // Top-level statements are checked first: in web mode their variables are module globals
    // that functions may read and write.
    this.currentFn = null;
    this.loopDepth = 0;
    for (const s of topStmts) this.checkStmt(s);
    const globalScope = this.scopes[0];
    this.scopes = [];

    for (const fn of this.fns) this.checkFnBody(fn, this.web || this.server ? globalScope : null);
    this.currentFn = null;

    let changed = true;
    while (changed) {
      changed = false;
      for (const fn of this.fns) {
        if (fn.usesStdio) continue;
        let uses = fn.directStdio;
        if (!uses) {
          for (const c of fn.calls) {
            const callee = this.fnMap.get(c);
            if (callee?.usesStdio) {
              uses = true;
              break;
            }
          }
        }
        if (uses) {
          fn.usesStdio = true;
          changed = true;
        }
      }
    }
    let mainUses = this.topDirectStdio;
    if (!mainUses) {
      for (const c of this.topCalls) {
        if (this.fnMap.get(c)?.usesStdio) {
          mainUses = true;
          break;
        }
      }
    }
    const main: MainInfo = { usesStdio: mainUses, directStdio: this.topDirectStdio, calls: this.topCalls };

    if (this.server && this.firstDbUsePos && this.dbPath === null) {
      this.error(this.firstDbUsePos, "'dbExec'/'dbQuery'/'dbScript' need a database: add dbOpen(\"data.db\") at the top level of the server program");
    }
    if (this.diags.length > 0) throw new CompileError(this.diags);
    return { fns: this.fns, fnMap: this.fnMap, main, topStmts, objects: this.objects, imports: this.webImports, tests: this.tests };
  }

  // ---------------------------------------------------------------- imports

  processImport(s: Stmt & { kind: 'import' }): void {
    if (!this.web) {
      this.error(s, 'imports are only resolved in file-based compiles: use bloodscript run/build/check/serve <file> (web modules use bloodscript dev, web build, or build --target js)');
      return;
    }
    if (!this.resolveImport) {
      this.error(s, 'imports need a file-based compile (bloodscript dev, bloodscript web build, or build --target js)');
      return;
    }
    const res = this.resolveImport(s.specifier, s);
    if (!res.ok) {
      for (const msg of res.errors) this.error(s, msg);
      return;
    }
    for (const n of s.names) {
      if (this.importFns.has(n.local) || this.fnMap.has(n.local) || this.currentScope().has(n.local)) {
        this.error(s, `'${n.local}' is already declared in this module`);
        continue;
      }
      const blood = `__imp${++this.importCounter}_${mangle(n.local)}`;
      const sig = res.functions[n.imported];
      if (sig) {
        const params: Decl[] = sig.params.map((pt, i) => this.allocDecl(`p${i}`, pt, 'param', s));
        const fn: FnInfo = {
          name: n.local,
          params,
          returnType: sig.returnType,
          body: [],
          pos: s,
          blood,
          calls: new Set(),
          directStdio: false,
          usesStdio: false,
          async: sig.async,
        };
        this.importFns.set(n.local, fn);
        this.webImports.push({ jsSpecifier: res.jsSpecifier, imported: n.imported, local: n.local, blood, pos: s });
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(res.consts, n.imported)) {
        const decl = this.allocDecl(n.local, res.consts[n.imported], 'const', s);
        decl.blood = blood;
        this.introDecl(n.local, decl, s);
        this.webImports.push({ jsSpecifier: res.jsSpecifier, imported: n.imported, local: n.local, blood, pos: s });
        continue;
      }
      const fnNames = Object.keys(res.functions);
      const constNames = Object.keys(res.consts);
      this.error(
        s,
        `module '${s.specifier}' has no export named '${n.imported}' (exported functions: ${fnNames.join(', ') || '(none)'}; exported consts: ${constNames.join(', ') || '(none)'})`,
      );
    }
  }

  // ---------------------------------------------------------------- types

  resolveTypeNode(node: TypeNode): Type {
    switch (node.kind) {
      case 'prim':
        if (node.name === 'bytes' && !this.server) {
          this.error(node, "'bytes' is only available in server mode (bloodscript serve or build --target server)");
          return ERROR_TYPE;
        }
        return primType(node.name);
      case 'promise': {
        if (!this.web) this.error(node, "'Promise<T>' is only available in web mode (JavaScript backend)");
        return { kind: 'promise', elem: this.resolveTypeNode(node.elem) };
      }
      case 'event':
        if (!this.web) this.error(node, "'Event' is only available in web mode (JavaScript backend)");
        return { kind: 'event' };
      case 'element':
        if (!this.web) this.error(node, "'Element' is only available in web mode (JavaScript backend)");
        return { kind: 'element' };
      case 'json':
        return { kind: 'json' };
      case 'optional': {
        const inner = this.resolveTypeNode(node.elem);
        if (inner.kind === 'void') this.error(node, "'void' cannot be optional");
        if (inner.kind === 'optional') {
          this.error(node, 'nested optional types are not supported (T? is already optional)');
          return inner;
        }
        return { kind: 'optional', elem: inner };
      }
      case 'map': {
        const key = this.resolveTypeNode(node.key);
        const value = this.resolveTypeNode(node.value);
        if (key.kind !== 'string') this.error(node, `Map keys must be string (Map<string, V>), got ${typeToString(key)}`);
        if (value.kind === 'void') this.error(node, "Map values cannot be 'void'");
        return { kind: 'map', key, value };
      }
      case 'set': {
        const elem = this.resolveTypeNode(node.elem);
        if (elem.kind !== 'string') this.error(node, `Set elements must be string (Set<string>), got ${typeToString(elem)}`);
        return { kind: 'set', elem };
      }
      case 'function': {
        const params = node.params.map((p) => this.resolveTypeNode(p));
        for (const p of params) if (p.kind === 'void') this.error(node, "function type parameters cannot be 'void'");
        const ret = this.resolveTypeNode(node.ret);
        return { kind: 'function', params, ret };
      }
      case 'array':
        return { kind: 'array', elem: this.resolveTypeNode(node.elem) };
      case 'object': {
        const seen = new Set<string>();
        const fields: ObjectField[] = [];
        for (const f of node.fields) {
          if (seen.has(f.name)) {
            this.error(f, `duplicate field '${f.name}' in object type`);
            continue;
          }
          seen.add(f.name);
          fields.push({ name: f.name, type: this.resolveTypeNode(f.type) });
        }
        fields.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        const key = `{${fields.map((f) => `${f.name}:${typeKey(f.type)}`).join(',')}}`;
        const info = this.internObject(key, fields);
        return { kind: 'object', fields: info.fields, objId: info.objId, name: info.name, key: info.key };
      }
    }
  }

  internObject(key: string, fields: ObjectField[]): ObjectInfo {
    const existing = this.objectMap.get(key);
    if (existing) return existing;
    const objId = this.objects.length + 1;
    const info: ObjectInfo = { objId, name: `BsObj${objId}`, key, fields };
    this.objects.push(info);
    this.objectMap.set(key, info);
    return info;
  }

  // ---------------------------------------------------------------- scopes

  allocDecl(name: string, type: Type, declKind: Decl['declKind'], pos: Pos): Decl {
    const id = this.nextDeclId++;
    return { id, name, type, declKind, blood: `v${id}_${mangle(name)}`, pos };
  }

  currentScope(): Map<string, Decl> {
    return this.scopes[this.scopes.length - 1];
  }

  lookup(name: string): Decl | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const d = this.scopes[i].get(name);
      if (d) return d;
    }
    return undefined;
  }

  pushScope(): void {
    this.scopes.push(new Map());
  }

  popScope(): void {
    this.scopes.pop();
  }

  introDecl(name: string, decl: Decl, pos: Pos): void {
    const scope = this.currentScope();
    if (scope.has(name)) {
      this.error(pos, `'${name}' is already declared in this scope`);
      return;
    }
    scope.set(name, decl);
  }

  // ---------------------------------------------------------------- functions

  registerFn(s: Stmt & { kind: 'func' }): void {
    if (s.name === 'main') {
      this.error(s, "'main' is reserved: top-level statements form the program entry in BloodScript");
      return;
    }
    if (this.fnMap.has(s.name)) {
      this.error(s, `function '${s.name}' is already declared`);
      return;
    }
    if (this.importFns.has(s.name)) {
      this.error(s, `function '${s.name}' conflicts with an imported name in this module`);
      return;
    }
    const paramsSeen = new Set<string>();
    const params: Decl[] = [];
    for (const p of s.params) {
      if (paramsSeen.has(p.name)) {
        this.error(p, `duplicate parameter '${p.name}' in function '${s.name}'`);
        continue;
      }
      paramsSeen.add(p.name);
      const t = this.resolveTypeNode(p.typeNode);
      if (t.kind === 'void') this.error(p, "parameter type cannot be 'void'");
      params.push(this.allocDecl(p.name, t, 'param', p));
    }
    let returnType = s.returnType ? this.resolveTypeNode(s.returnType) : primType('void');
    const isAsync = s.async === true;
    if (isAsync) {
      if (!this.web) {
        this.error(s, 'async functions are only available in web mode (JavaScript backend)');
      }
      if (returnType.kind !== 'promise') {
        this.error(
          s,
          `async function '${s.name}' must declare a Promise<T> return type (for example ': Promise<void>', or ': Promise<${returnType.kind === 'void' ? 'string' : typeToString(returnType)}>')`,
        );
        returnType = { kind: 'promise', elem: returnType.kind === 'void' ? primType('void') : returnType };
      }
    } else if (this.web && returnType.kind === 'promise') {
      this.error(s, `function '${s.name}' returns ${typeToString(returnType)} but is not async (add 'async' before function)`);
    }
    const fn: FnInfo = {
      name: s.name,
      params,
      returnType,
      body: s.body,
      pos: s,
      blood: `fn_${mangle(s.name)}`,
      calls: new Set(),
      directStdio: false,
      usesStdio: false,
      async: isAsync,
    };
    s.fn = fn;
    this.fnMap.set(s.name, fn);
    this.fns.push(fn);
  }

  checkFnBody(fn: FnInfo, globals: Map<string, Decl> | null): void {
    this.currentFn = fn;
    this.loopDepth = 0;
    this.breakables = [];
    this.narrowings = new Map();
    this.scopes = globals ? [globals, new Map()] : [new Map()];
    for (const p of fn.params) {
      if (!this.currentScope().has(p.name)) this.currentScope().set(p.name, p);
    }
    for (const st of fn.body) this.checkStmt(st);
    const effReturn = fn.returnType.kind === 'promise' ? fn.returnType.elem : fn.returnType;
    if (effReturn.kind !== 'void' && !blockTerminates(fn.body)) {
      this.error(fn.pos, `missing return: function '${fnLabel(fn.name)}' must return a value of type ${typeToString(fn.returnType)} on every path`);
    }
    this.scopes = [];
    this.currentFn = null;
    this.loopDepth = 0;
    this.breakables = [];
    this.narrowings = new Map();
  }

  // ---------------------------------------------------------------- statements

  checkScopedStmt(s: Stmt): void {
    this.pushScope();
    this.checkStmt(s);
    this.popScope();
  }

  checkScopedStmtNarrowed(s: Stmt, decl: Decl | undefined): void {
    this.pushScope();
    if (decl && decl.type.kind === 'optional') {
      const prev = this.narrowings.get(decl.id);
      this.narrowings.set(decl.id, decl.type.elem);
      this.checkStmt(s);
      if (prev === undefined) this.narrowings.delete(decl.id);
      else this.narrowings.set(decl.id, prev);
    } else {
      this.checkStmt(s);
    }
    this.popScope();
  }

  checkCondition(e: Expr, what: string): void {
    const t = this.checkExpr(e);
    if (t.kind !== 'boolean') {
      this.error(e, `${what} condition must be boolean, got ${typeToString(t)} (BloodScript never coerces other types to boolean)`);
    }
  }

  checkStmt(s: Stmt): void {
    switch (s.kind) {
      case 'block':
        this.pushScope();
        for (const st of s.body) this.checkStmt(st);
        this.popScope();
        return;
      case 'let':
        this.checkLetStmt(s);
        return;
      case 'expr':
        this.checkEffectExpr(s.expr);
        return;
      case 'if': {
        this.checkCondition(s.test, 'if');
        // Narrowing for optional variables: `if (x != null)` narrows x in the then-branch,
        // `if (x == null)` narrows x in the else-branch. Only simple `x ==/!= null` tests.
        let narrowed: Decl | undefined;
        let whenSome = false;
        const t = s.test;
        if (t.kind === 'binary' && (t.op === '==' || t.op === '!=')) {
          let idExpr: Expr | undefined;
          let other: Expr | undefined;
          if (t.left.kind === 'null') { idExpr = t.right; other = t.left; }
          else if (t.right.kind === 'null') { idExpr = t.left; other = t.right; }
          if (idExpr && idExpr.kind === 'ident' && other && other.kind === 'null' && idExpr.decl && idExpr.decl.type.kind === 'optional') {
            narrowed = idExpr.decl;
            whenSome = t.op === '!=';
          }
        }
        if (narrowed && whenSome) s.narrowCons = narrowed;
        if (narrowed && !whenSome) s.narrowAlt = narrowed;
        this.checkScopedStmtNarrowed(s.consequent, narrowed && whenSome ? narrowed : undefined);
        if (s.alternate) this.checkScopedStmtNarrowed(s.alternate, narrowed && !whenSome ? narrowed : undefined);
        return;
      }
      case 'switch': {
        const dt = this.checkExpr(s.disc);
        const okKind = dt.kind === 'number' || dt.kind === 'float' || dt.kind === 'string' || dt.kind === 'boolean';
        if (!okKind) this.error(s.disc, `'switch' needs a number, float, string or boolean value, got ${typeToString(dt)}`);
        let seenDefault = false;
        this.breakables.push('switch');
        for (const c of s.cases) {
          if (c.test) {
            const tt = this.checkExpr(c.test);
            if (okKind && !sameType(tt, dt)) this.error(c.test, `case value must be ${typeToString(dt)}, got ${typeToString(tt)}`);
          } else {
            if (seenDefault) this.error(c, "duplicate 'default' in switch");
            seenDefault = true;
          }
          this.pushScope();
          for (const st of c.body) this.checkStmt(st);
          this.popScope();
        }
        this.breakables.pop();
        return;
      }
      case 'dowhile':
        this.loopDepth++;
        this.breakables.push('loop');
        this.checkScopedStmt(s.body);
        this.breakables.pop();
        this.loopDepth--;
        this.checkCondition(s.test, 'do...while');
        return;
      case 'throw': {
        const t = this.checkExpr(s.value);
        if (t.kind !== 'string') this.error(s.value, `'throw' needs a string message, got ${typeToString(t)}`);
        return;
      }
      case 'try': {
        this.pushScope();
        for (const st of s.body) this.checkStmt(st);
        this.popScope();
        this.pushScope();
        if (s.catchVar !== undefined) {
          const decl = this.allocDecl(s.catchVar, primType('string'), 'const', s);
          s.catchDecl = decl;
          this.introDecl(s.catchVar, decl, s);
        }
        for (const st of s.catchBody) this.checkStmt(st);
        this.popScope();
        return;
      }
      case 'while':
        this.checkCondition(s.test, 'while');
        this.loopDepth++;
        this.breakables.push('loop');
        this.checkScopedStmt(s.body);
        this.breakables.pop();
        this.loopDepth--;
        return;
      case 'for': {
        this.pushScope();
        if (s.init) {
          if (s.init.kind === 'let') this.checkLetStmt(s.init);
          else this.checkEffectExpr(s.init.expr);
        }
        if (s.test) this.checkCondition(s.test, 'for');
        if (s.update) this.checkEffectExpr(s.update);
        this.loopDepth++;
        this.breakables.push('loop');
        this.checkScopedStmt(s.body);
        this.breakables.pop();
        this.loopDepth--;
        this.popScope();
        return;
      }
      case 'forof': {
        const it = this.checkExpr(s.iterable);
        let elem: Type = ERROR_TYPE;
        if (it.kind === 'array') {
          elem = it.elem;
          if (elem.kind === 'void') {
            this.error(s.iterable, 'cannot iterate over an array with an unknown element type');
            elem = ERROR_TYPE;
          }
        } else {
          this.error(s.iterable, `for...of expects an array, got ${typeToString(it)}`);
        }
        this.pushScope();
        const decl = this.allocDecl(s.name, elem, 'forof', s);
        s.decl = decl;
        this.introDecl(s.name, decl, s);
        this.loopDepth++;
        this.breakables.push('loop');
        this.checkScopedStmt(s.body);
        this.breakables.pop();
        this.loopDepth--;
        this.popScope();
        return;
      }
      case 'return': {
        if (!this.currentFn) {
          this.error(s, 'return outside of function: top-level code cannot return');
          if (s.value) this.checkExpr(s.value);
          return;
        }
        const rt = this.currentFn.returnType;
        const eff = rt.kind === 'promise' ? rt.elem : rt;
        if (this.currentFn.arrowInferReturn) {
          if (s.value) {
            const t = this.checkExpr(s.value);
            if (t.kind === 'void') {
              this.error(s.value, 'arrow function return value cannot be void');
            } else if (!this.currentFn.inferredReturn) {
              this.currentFn.inferredReturn = t;
            } else if (!sameType(this.currentFn.inferredReturn, t)) {
              this.error(s.value, `arrow returns must all have the same type: expected ${typeToString(this.currentFn.inferredReturn)}, got ${typeToString(t)}`);
            }
          }
          return;
        }
        if (s.value) {
          if (eff.kind === 'void') {
            if (rt.kind === 'void') {
              this.error(s, `function '${this.currentFn.name}' has no return type and cannot return a value (add ': type' to its signature)`);
            } else {
              this.error(s, `function '${this.currentFn.name}' returns ${typeToString(rt)} and cannot return a value`);
            }
            this.checkExpr(s.value);
          } else {
            const vt = this.checkExprWithExpected(s.value, eff);
            if (!this.assignableTo(eff, vt) && !(rt.kind === 'promise' && sameType(rt, vt))) {
              const hint = vt.kind === 'promise' ? " (did you forget 'await'?)" : '';
              this.error(s.value, `function '${this.currentFn.name}' must return ${typeToString(eff)}${rt.kind === 'promise' ? ` (or ${typeToString(rt)})` : ''}, got ${typeToString(vt)}${hint}`);
            }
          }
        } else if (eff.kind !== 'void') {
          this.error(s, `function '${this.currentFn.name}' must return a value of type ${typeToString(eff)}${rt.kind === 'promise' ? ` (or ${typeToString(rt)})` : ''}`);
        }
        return;
      }
      case 'break':
        if (this.breakables.length === 0 && this.loopDepth === 0) this.error(s, "'break' outside of a loop or switch");
        return;
      case 'continue': {
        const top = this.breakables[this.breakables.length - 1];
        if (top === 'switch') {
          if (this.breakables.includes('loop')) this.error(s, "'continue' cannot cross a switch case to reach an outer loop yet");
          else this.error(s, "'continue' outside of a loop");
        } else if (this.loopDepth === 0) {
          this.error(s, "'continue' outside of a loop");
        }
        return;
      }
      case 'func':
        this.error(s, 'functions can only be declared at top level in BloodScript v0.1');
        return;
      case 'import':
        this.error(s, 'imports are only allowed at the top level of a web module');
        return;
    }
  }

  checkLetStmt(s: Stmt & { kind: 'let' }): void {
    const ann = s.typeNode ? this.resolveTypeNode(s.typeNode) : undefined;
    if (s.declKind === 'const' && !s.init) {
      this.error(s, `const '${s.name}' requires an initializer`);
    }
    if (ann && ann.kind === 'void') {
      this.error(s, "'void' cannot be used as a variable type");
    }
    let type: Type;
    if (ann) {
      type = ann;
      if (s.init) {
        const it = this.checkExprWithExpected(s.init, ann);
        if (!this.assignableTo(ann, it)) {
          const hint = it.kind === 'promise' && ann.kind !== 'promise' ? " (did you forget 'await'?)" : '';
          this.error(s.init, `type mismatch: '${s.name}' is annotated as ${typeToString(ann)} but its initializer has type ${typeToString(it)}${hint}`);
        }
      } else if (ann.kind === 'object') {
        this.error(s, `object variable '${s.name}' needs an initializer (objects have no default value in v0.1)`);
      }
    } else if (s.init) {
      type = this.checkExpr(s.init);
      if (type.kind === 'void') {
        this.error(s.init, `cannot initialize '${s.name}' with a void expression`);
        type = ERROR_TYPE;
      } else if (type.kind === 'array' && type.elem.kind === 'void') {
        this.error(s.init, 'cannot infer the element type of an empty array here; add a type annotation');
        type = ERROR_TYPE;
      } else if (type.kind === 'null') {
        this.error(s.init, `cannot infer the type of '${s.name}' from null; add an optional type annotation (for example 'let ${s.name}: number? = null')`);
        type = ERROR_TYPE;
      }
    } else {
      this.error(s, `variable '${s.name}' needs a type annotation or an initializer`);
      type = ERROR_TYPE;
    }
    if (this.server && this.currentFn === null && s.init) {
      const bad = this.findGlobalRef(s.init);
      if (bad) {
        this.error(bad, `top-level variable '${bad.name}' cannot be referenced in another top-level initializer on the server backend; use a literal or move the logic into a function`);
      }
      const badCall = this.findInitEffect(s.init);
      if (badCall) {
        this.error(badCall, `'${badCall.webProp}' cannot be used in a top-level variable initializer on the server backend; assign it inside a function or run it as a top-level statement`);
      }
    }
    const decl = this.allocDecl(s.name, type, s.declKind, s);
    s.decl = decl;
    this.introDecl(s.name, decl, s);
  }

  /** Finds a stateful server built-in call inside a top-level variable initializer (those run before the request context exists). */
  findInitEffect(e: Expr): Expr | null {
    if (e.kind === 'call' && e.builtin === 'server') {
      const w = e.webProp ?? '';
      if (['dbExec', 'dbQuery', 'dbScript', 'session.get', 'session.set', 'session.destroy', 'csrfToken', 'csrfCheck'].includes(w)) return e;
    }
    switch (e.kind) {
      case 'number': case 'float': case 'string': case 'boolean': case 'ident':
        return null;
      case 'template':
        for (const p of e.parts) {
          if (typeof p === 'string') continue;
          const b = this.findInitEffect(p);
          if (b) return b;
        }
        return null;
      case 'unary': return this.findInitEffect(e.expr);
      case 'update': return this.findInitEffect(e.target);
      case 'binary': case 'logical': return this.findInitEffect(e.left) ?? this.findInitEffect(e.right);
      case 'cond': return this.findInitEffect(e.test) ?? this.findInitEffect(e.consequent) ?? this.findInitEffect(e.alternate);
      case 'call': {
        const isBuiltinCallee = e.builtin === 'server' || e.builtin === 'console.log' || e.builtin === 'array.push' || e.builtin === 'array.join' || e.builtin === 'string' || e.builtin === 'math' || e.builtin === 'global';
        if (!isBuiltinCallee) {
          const cb = this.findInitEffect(e.callee);
          if (cb) return cb;
        }
        for (const a of e.args) {
          const b = this.findInitEffect(a);
          if (b) return b;
        }
        return null;
      }
      case 'member': return this.findInitEffect(e.object);
      case 'index': return this.findInitEffect(e.object) ?? this.findInitEffect(e.index);
      case 'array':
        for (const el of e.elements) {
          const b = this.findInitEffect(el);
          if (b) return b;
        }
        return null;
      case 'object':
        for (const f of e.fields) {
          const b = this.findInitEffect(f.value);
          if (b) return b;
        }
        return null;
      case 'assign': return this.findInitEffect(e.target) ?? this.findInitEffect(e.value);
    }
    return null;
  }

  /** Finds a reference to an already-declared top-level global inside an expression (used for server init checks). */
  findGlobalRef(e: Expr): (Expr & { kind: 'ident' }) | null {
    if (e.kind === 'ident' && e.decl && this.scopes.length > 0 && this.scopes[0].get(e.decl.name) === e.decl) return e;
    switch (e.kind) {
      case 'number': case 'float': case 'string': case 'boolean': case 'ident':
        return null;
      case 'template':
        for (const p of e.parts) {
          if (typeof p === 'string') continue;
          const bad = this.findGlobalRef(p);
          if (bad) return bad;
        }
        return null;
      case 'unary': return this.findGlobalRef(e.expr);
      case 'update': return this.findGlobalRef(e.target);
      case 'binary': case 'logical':
        return this.findGlobalRef(e.left) ?? this.findGlobalRef(e.right);
      case 'cond':
        return this.findGlobalRef(e.test) ?? this.findGlobalRef(e.consequent) ?? this.findGlobalRef(e.alternate);
      case 'call': {
        const badCallee = this.findGlobalRef(e.callee);
        if (badCallee) return badCallee;
        for (const a of e.args) {
          const bad = this.findGlobalRef(a);
          if (bad) return bad;
        }
        return null;
      }
      case 'member': return this.findGlobalRef(e.object);
      case 'index': return this.findGlobalRef(e.object) ?? this.findGlobalRef(e.index);
      case 'array': {
        for (const el of e.elements) {
          const bad = this.findGlobalRef(el);
          if (bad) return bad;
        }
        return null;
      }
      case 'object': {
        for (const f of e.fields) {
          const bad = this.findGlobalRef(f.value);
          if (bad) return bad;
        }
        return null;
      }
      case 'assign': return this.findGlobalRef(e.target) ?? this.findGlobalRef(e.value);
    }
  }

  // ---------------------------------------------------------------- expressions

  isUnresolvedEmptyArray(e: Expr): boolean {
    return e.kind === 'array' && e.elements.length === 0 && (e.ty === undefined || e.ty.kind !== 'array' || e.ty.elem.kind === 'void');
  }

  checkEffectExpr(e: Expr): Type {
    const saved = this.effectAllowed;
    this.effectAllowed = true;
    try {
      return this.checkExpr(e);
    } finally {
      this.effectAllowed = saved;
    }
  }

  checkExprWithExpected(e: Expr, expected: Type): Type {
    if (e.kind === 'call' && e.callee.kind === 'ident' && (expected.kind === 'map' || expected.kind === 'set')) {
      const nm = e.callee.name;
      const wantName = expected.kind === 'map' ? 'mapNew' : 'setNew';
      if (nm === wantName && !this.fnMap.has(nm) && !this.lookup(nm)) {
        if (e.args.length !== 0) {
          this.error(e, `'${nm}' expects 0 arguments, got ${e.args.length}`);
          for (const a of e.args) this.checkExpr(a);
        }
        e.builtin = expected.kind;
        e.webProp = 'new';
        e.ty = expected;
        return expected;
      }
    }
    if (e.kind === 'array' && expected.kind === 'array') {
      if (e.elements.length === 0) {
        e.ty = expected;
        return expected;
      }
      // Array literal with an expected array type: elements may also coerce into optional element types.
      const savedEff = this.effectAllowed;
      this.effectAllowed = false;
      try {
        for (const el of e.elements) {
          const t = this.isUnresolvedEmptyArray(el) ? this.checkExprWithExpected(el, expected.elem) : this.checkExpr(el);
          if (!this.assignableTo(expected.elem, t)) {
            this.error(el, `array elements must all have the same type: expected ${typeToString(expected.elem)}, got ${typeToString(t)}`);
          }
        }
      } finally {
        this.effectAllowed = savedEff;
      }
      e.ty = expected;
      return expected;
    }
    if (e.kind === 'arrow') {
      const expectedFn = expected.kind === 'function' ? expected : undefined;
      return this.checkArrow(e, expectedFn?.params, expectedFn?.ret);
    }
    const saved = this.effectAllowed;
    this.effectAllowed = false;
    try {
      const t = this.checkExpr(e);
      if (t.kind === 'array' && t.elem.kind === 'void') {
        this.error(e, 'cannot infer the element type of an empty array here; add a type annotation');
      }
      return t;
    } finally {
      this.effectAllowed = saved;
    }
  }

  checkExpr(e: Expr): Type {
    const t = this.checkExprInner(e);
    e.ty = t;
    return t;
  }

  checkExprInner(e: Expr): Type {
    const allowEffect = this.effectAllowed;
    this.effectAllowed = false;
    switch (e.kind) {
      case 'number':
        return primType('number');
      case 'float':
        return primType('float');
      case 'string':
        return primType('string');
      case 'boolean':
        return primType('boolean');
      case 'null':
        return { kind: 'null' };
      case 'arrow':
        return this.checkArrow(e, undefined, undefined);
      case 'template': {
        for (const p of e.parts) {
          if (typeof p === 'string') continue;
          const t = this.checkExpr(p);
          if (!isPrintable(t)) {
            this.error(p, `cannot interpolate a value of type ${typeToString(t)} in a template literal (only number, float, string, boolean)`);
          }
        }
        return primType('string');
      }
      case 'ident': {
        const decl = this.lookup(e.name);
        if (!decl) {
          if (e.name === 'console') {
            this.error(e, "'console' can only be used as console.log(...)");
          } else if (e.name === 'dom') {
            this.error(e, this.web ? "'dom' can only be used as dom.<function>(...)" : WEB_API_HINT);
          } else if (e.name === 'Math') {
            this.error(e, "'Math' can only be used as Math.<function>(...)");
          } else if (e.name === 'JSON') {
            this.error(e, "'JSON' can only be used as JSON.parse(...) or JSON.stringify(...)");
          } else if (e.name === 'req') {
            this.error(e, this.server ? "'req' can only be used as req.<function>(...)" : REQ_HINT);
          } else if (e.name === 'res') {
            this.error(e, this.server ? "'res' can only be used as res.<function>(...)" : RES_HINT);
          } else if (e.name === 'session') {
            this.error(e, this.server ? "'session' can only be used as session.get(...), session.set(...) or session.destroy()" : "'session' is only available in server mode (bloodscript serve or build --target server)");
          } else if (this.currentFn && this.topVarNames.has(e.name)) {
            this.error(e, `'${e.name}' is a top-level variable and is not visible inside functions in v0.1; pass it as a parameter instead`);
          } else if (this.fnMap.has(e.name) || this.importFns.has(e.name)) {
            this.error(e, `function '${e.name}' cannot be used as a value in v0.1 (call it with (...))`);
          } else {
            this.error(e, `unknown identifier '${e.name}'`);
          }
          return ERROR_TYPE;
        }
        e.decl = decl;
        return this.narrowings.get(decl.id) ?? decl.type;
      }
      case 'unary': {
        const t = this.checkExpr(e.expr);
        if (e.op === '!') {
          if (t.kind !== 'boolean') this.error(e, `operator '!' needs a boolean, got ${typeToString(t)}`);
          return primType('boolean');
        }
        if (t.kind !== 'number' && t.kind !== 'float') {
          this.error(e, `operator '${e.op}' needs a number or float, got ${typeToString(t)}`);
          return ERROR_TYPE;
        }
        return t;
      }
      case 'update': {
        if (!allowEffect) {
          this.error(e, `'${e.op}' can only be used as a statement in BloodScript v0.1`);
        }
        const t = this.checkLvalue(e.target);
        e.target.ty = t;
        if (t.kind !== 'number' && t.kind !== 'float') {
          this.error(e, `operator '${e.op}' needs a number or float, got ${typeToString(t)}`);
          return ERROR_TYPE;
        }
        return t;
      }
      case 'binary':
        return this.checkBinary(e);
      case 'logical': {
        const lt = this.checkExpr(e.left);
        const rt = this.checkExpr(e.right);
        if (lt.kind !== 'boolean' || rt.kind !== 'boolean') {
          this.error(e, `operator '${e.op}' needs two booleans, got ${typeToString(lt)} and ${typeToString(rt)}`);
        }
        return primType('boolean');
      }
      case 'cond': {
        this.checkCondition(e.test, 'ternary');
        const ct = this.checkExpr(e.consequent);
        const at = this.checkExpr(e.alternate);
        if (ct.kind === 'array' && ct.elem.kind === 'void') {
          this.error(e.consequent, 'cannot infer the element type of an empty array here; add a type annotation');
        }
        if (ct.kind === 'null' && at.kind === 'null') {
          this.error(e, 'cannot infer the type of a ternary where both branches are null; add an optional type annotation to the target');
          return { kind: 'null' };
        }
        if (ct.kind === 'null' && at.kind !== 'null') {
          return { kind: 'optional', elem: at };
        }
        if (at.kind === 'null' && ct.kind !== 'null') {
          return { kind: 'optional', elem: ct };
        }
        if (!sameType(ct, at)) {
          this.error(e, `ternary branches have different types: ${typeToString(ct)} and ${typeToString(at)}`);
        }
        return ct;
      }
      case 'await': {
        if (!this.web) {
          this.error(e, "'await' is only available in web mode (JavaScript backend)");
          this.checkExpr(e.expr);
          return ERROR_TYPE;
        }
        const t = this.checkExpr(e.expr);
        if (!this.currentFn || !this.currentFn.async) {
          this.error(e, "'await' can only be used inside an async function");
        }
        if (t.kind !== 'promise') {
          this.error(e, `'await' needs a Promise<T>, got ${typeToString(t)}`);
          return ERROR_TYPE;
        }
        return t.elem;
      }
      case 'call':
        return this.checkCall(e);
      case 'member': {
        const ot = this.checkExpr(e.object);
        if ((ot.kind === 'array' || ot.kind === 'string') && e.property === 'length') {
          return primType('number');
        }
        if (ot.kind === 'object') {
          const f = ot.fields.find((x) => x.name === e.property);
          if (f) return f.type;
          this.error(e, `object has no field '${e.property}' (fields: ${ot.fields.map((x) => x.name).join(', ')})`);
          return ERROR_TYPE;
        }
        if (ot.kind === 'event') {
          const f = EVENT_FIELDS[e.property];
          if (f) return primType(f);
          this.error(e, `event has no property '${e.property}' (fields: ${Object.keys(EVENT_FIELDS).join(', ')}; methods: preventDefault(), stopPropagation())`);
          return ERROR_TYPE;
        }
        if (ot.kind === 'element') {
          const f = ELEMENT_PROPS[e.property];
          if (f) return primType(f);
          this.error(e, `element has no property '${e.property}' (properties: ${Object.keys(ELEMENT_PROPS).join(', ')}; methods: ${Object.keys(ELEMENT_METHODS).join(', ')} — call methods with (...))`);
          return ERROR_TYPE;
        }
        if (ot.kind === 'optional') {
          this.error(e, `value of type ${typeToString(ot)} has no property '${e.property}' — check it with 'if (x != null)' or use 'x ?? fallback' first`);
          return ERROR_TYPE;
        }
        if (ot.kind === 'map' && e.property === 'size') return primType('number');
        if (ot.kind === 'set' && e.property === 'size') return primType('number');
        if (ot.kind === 'map' || ot.kind === 'set') {
          this.error(e, `${typeToString(ot)} has no property '${e.property}' (use .size or call a method)`);
          return ERROR_TYPE;
        }
        if (ot.kind === 'promise') {
          this.error(e, `Promise<${typeToString(ot.elem)}> has no property '${e.property}' (use 'await' first)`);
          return ERROR_TYPE;
        }
        this.error(e, `type ${typeToString(ot)} has no property '${e.property}' in BloodScript v0.1${e.property === 'length' ? '' : ' (only arrays and objects have properties)'}`);
        return ERROR_TYPE;
      }
      case 'index': {
        const ot = this.checkExpr(e.object);
        const it = this.checkExpr(e.index);
        if (it.kind !== 'number') {
          this.error(e.index, `array index must be number, got ${typeToString(it)}`);
        }
        if (ot.kind === 'map') {
          this.error(e, "Maps are read with m.get(key) / m.keys() / m.values() — [] indexing is not supported");
          return ERROR_TYPE;
        }
        if (ot.kind !== 'array') {
          this.error(e, `cannot index a value of type ${typeToString(ot)} (only arrays are indexable in v0.1)`);
          return ERROR_TYPE;
        }
        if (ot.elem.kind === 'void') return ERROR_TYPE;
        return ot.elem;
      }
      case 'array': {
        if (e.elements.length === 0) {
          return { kind: 'array', elem: primType('void') };
        }
        let elemTy: Type | undefined;
        let sawNull = false;
        for (const el of e.elements) {
          if (this.isUnresolvedEmptyArray(el)) continue;
          const t = this.checkExpr(el);
          if (t.kind === 'null') {
            sawNull = true;
            continue;
          }
          if (!elemTy) {
            elemTy = t;
          } else if (!sameType(elemTy, t)) {
            this.error(el, `array elements must all have the same type: expected ${typeToString(elemTy)}, got ${typeToString(t)}`);
          }
        }
        if (!elemTy) {
          if (sawNull) {
            this.error(e, 'cannot infer the array element type from null; add a type annotation (for example "number?[]")');
            return { kind: 'array', elem: ERROR_TYPE };
          }
          return { kind: 'array', elem: primType('void') };
        }
        const baseTy = elemTy;
        for (const el of e.elements) {
          if (this.isUnresolvedEmptyArray(el)) this.checkExprWithExpected(el, baseTy);
        }
        return { kind: 'array', elem: sawNull ? { kind: 'optional', elem: baseTy } : baseTy };
      }
      case 'object': {
        const seen = new Set<string>();
        const fields: ObjectField[] = [];
        for (const f of e.fields) {
          if (seen.has(f.name)) {
            this.error(f, `duplicate field '${f.name}' in object literal`);
            continue;
          }
          seen.add(f.name);
          const ft = this.checkExpr(f.value);
          if (ft.kind === 'array' && ft.elem.kind === 'void') {
            this.error(f.value, 'cannot infer the element type of an empty array here; add a type annotation');
          }
          fields.push({ name: f.name, type: ft });
        }
        fields.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
        const key = `{${fields.map((f) => `${f.name}:${typeKey(f.type)}`).join(',')}}`;
        const info = this.internObject(key, fields);
        e.obj = info;
        return { kind: 'object', fields: info.fields, objId: info.objId, name: info.name, key: info.key };
      }
      case 'assign': {
        if (!allowEffect) {
          this.error(e, 'assignment cannot be used as a value in BloodScript v0.1; write it as a separate statement');
        }
        const tt = this.checkLvalue(e.target);
        e.target.ty = tt;
        if (e.target.kind === 'member' && (e.target.object.ty as Type | undefined)?.kind === 'element' && e.op !== '=') {
          this.error(e, `only '=' assignment is supported on element properties, got '${e.op}'`);
        }
        const vt = this.checkExprWithExpected(e.value, tt);
        if (e.op === '=') {
          if (!this.assignableTo(tt, vt)) {
            const hint = vt.kind === 'promise' ? " (did you forget 'await'?)" : '';
            this.error(e, `cannot assign a value of type ${typeToString(vt)} to a target of type ${typeToString(tt)}${hint}`);
          }
        } else if (e.op === '+=') {
          if (tt.kind === 'string') {
            if (!isPrintable(vt)) this.error(e, `operator '+=' on a string needs a printable value, got ${typeToString(vt)}`);
          } else if (tt.kind === 'number' || tt.kind === 'float') {
            if (!sameType(tt, vt)) this.error(e, `operator '+=' needs ${typeToString(tt)} and ${typeToString(tt)}, got ${typeToString(tt)} and ${typeToString(vt)}`);
          } else {
            this.error(e, `operator '+=' cannot be applied to ${typeToString(tt)}`);
          }
        } else {
          if (tt.kind !== 'number' && tt.kind !== 'float') {
            this.error(e, `operator '${e.op}' cannot be applied to ${typeToString(tt)}`);
          } else if (!sameType(tt, vt)) {
            this.error(e, `operator '${e.op}' needs ${typeToString(tt)} and ${typeToString(tt)}, got ${typeToString(tt)} and ${typeToString(vt)}`);
          }
        }
        return tt;
      }
    }
  }

  checkBinary(e: Expr & { kind: 'binary' }): Type {
    const lt = this.checkExpr(e.left);
    const rt = this.checkExpr(e.right);
    const op = e.op;
    if (op === '??') {
      if (lt.kind !== 'optional') {
        this.error(e, `operator '??' needs an optional value (T?) on the left, got ${typeToString(lt)}`);
        return ERROR_TYPE;
      }
      if (this.assignableTo(lt.elem, rt)) return lt.elem;
      if (rt.kind === 'optional' && sameType(lt.elem, rt.elem)) return lt;
      this.error(e, `operator '??' right side must be ${typeToString(lt.elem)}, got ${typeToString(rt)}`);
      return lt.elem;
    }
    if ((op === '==' || op === '!=') && ((lt.kind === 'null' && rt.kind === 'optional') || (rt.kind === 'null' && lt.kind === 'optional'))) {
      return primType('boolean');
    }
    if (op === '+') {
      if (lt.kind === 'number' && rt.kind === 'number') return lt;
      if (lt.kind === 'float' && rt.kind === 'float') return lt;
      // String concatenation: a string plus any printable scalar joins, like JavaScript.
      if ((lt.kind === 'string' && isPrintable(rt)) || (rt.kind === 'string' && isPrintable(lt))) {
        return primType('string');
      }
      if ((lt.kind === 'number' || lt.kind === 'float') && (rt.kind === 'number' || rt.kind === 'float')) {
        this.error(e, "operator '+' needs two numbers or two floats (there is no implicit number/float conversion in v0.1)");
      } else {
        this.error(e, `operator '+' cannot be applied to ${typeToString(lt)} and ${typeToString(rt)}`);
      }
      return isNumeric(lt) ? lt : ERROR_TYPE;
    }
    if (op === '-' || op === '*' || op === '/' || op === '%') {
      if ((lt.kind === 'number' || lt.kind === 'float') && sameType(lt, rt)) return lt;
      this.error(e, `operator '${op}' needs two numbers or two floats, got ${typeToString(lt)} and ${typeToString(rt)}`);
      return isNumeric(lt) ? lt : ERROR_TYPE;
    }
    if (op === '<' || op === '<=' || op === '>' || op === '>=') {
      const ok = (lt.kind === 'number' || lt.kind === 'float' || lt.kind === 'string') && sameType(lt, rt);
      if (!ok) this.error(e, `operator '${op}' cannot compare ${typeToString(lt)} and ${typeToString(rt)}`);
      return primType('boolean');
    }
    // == !=
    const ok = (lt.kind === 'number' || lt.kind === 'float' || lt.kind === 'string' || lt.kind === 'boolean') && sameType(lt, rt);
    if (!ok) {
      const hint = lt.kind === 'optional' || rt.kind === 'optional' ? " (optionals can only be compared with null: 'x == null' / 'x != null', or unwrapped with '??')" : '';
      this.error(e, `operator '${op}' cannot compare ${typeToString(lt)} and ${typeToString(rt)} (arrays and objects cannot be compared in v0.1)${hint}`);
    }
    return primType('boolean');
  }

  /** Error position if the lvalue depends on a narrowed optional variable (read-only inside narrowed branches). */
  narrowedRoot(e: Expr): Decl | null {
    let cur: Expr = e;
    while (cur.kind === 'member' || cur.kind === 'index') cur = cur.object;
    if (cur.kind !== 'ident') return null;
    const d = cur.decl ?? this.lookup(cur.name);
    return d && this.narrowings.has(d.id) ? d : null;
  }

  checkLvalue(target: Expr): Type {
    switch (target.kind) {
      case 'ident': {
        const decl = this.lookup(target.name);
        if (!decl) {
          this.error(target, `unknown identifier '${target.name}'`);
          return ERROR_TYPE;
        }
        target.decl = decl;
        if (this.narrowings.has(decl.id)) {
          this.error(target, `cannot assign to '${decl.name}' inside a narrowed branch (it is non-optional here)`);
          return this.narrowings.get(decl.id) as Type;
        }
        this.requireMutable(decl, target);
        return decl.type;
      }
      case 'member': {
        const ot = this.checkExpr(target.object);
        const nr = this.narrowedRoot(target);
        if (nr) {
          this.error(target, `cannot modify '${nr.name}' inside a narrowed branch yet (it is read-only here)`);
          return ERROR_TYPE;
        }
        if (ot.kind === 'object') {
          const f = ot.fields.find((x) => x.name === target.property);
          if (!f) {
            this.error(target, `object has no field '${target.property}'`);
            return ERROR_TYPE;
          }
          return f.type;
        }
        if (ot.kind === 'element') {
          const pr = ELEMENT_PROPS[target.property];
          if (!pr) {
            this.error(target, `element has no assignable property '${target.property}' (assignable: ${Object.keys(ELEMENT_PROPS).join(', ')})`);
            return ERROR_TYPE;
          }
          return primType(pr);
        }
        if (ot.kind === 'event') {
          this.error(target, 'event fields are read-only');
          return ERROR_TYPE;
        }
        if ((ot.kind === 'array' || ot.kind === 'string') && target.property === 'length') {
          this.error(target, "cannot assign to '.length'");
          return ERROR_TYPE;
        }
        this.error(target, `type ${typeToString(ot)} has no field '${target.property}'`);
        return ERROR_TYPE;
      }
      case 'index': {
        const ot = this.checkExpr(target.object);
        const nr = this.narrowedRoot(target);
        if (nr) {
          this.error(target, `cannot modify '${nr.name}' inside a narrowed branch yet (it is read-only here)`);
          return ERROR_TYPE;
        }
        const it = this.checkExpr(target.index);
        if (it.kind !== 'number') this.error(target.index, `array index must be number, got ${typeToString(it)}`);
        if (ot.kind !== 'array') {
          this.error(target, `cannot index a value of type ${typeToString(ot)}`);
          return ERROR_TYPE;
        }
        return ot.elem.kind === 'void' ? ERROR_TYPE : ot.elem;
      }
      default:
        this.error(target, 'invalid assignment target');
        return ERROR_TYPE;
    }
  }

  requireMutable(decl: Decl, pos: Pos): void {
    if (decl.declKind === 'let') return;
    if (decl.declKind === 'const') {
      this.error(pos, `cannot assign to '${decl.name}': it is declared with const`);
    } else if (decl.declKind === 'param') {
      this.error(pos, `cannot assign to '${decl.name}': parameters are read-only in BloodScript v0.1`);
    } else {
      this.error(pos, `cannot assign to '${decl.name}': for...of bindings are read-only in BloodScript v0.1`);
    }
  }

  /** Whether a value of `source` type may be assigned to a target of `target` type (T -> T?, null -> T?). */
  assignableTo(target: Type, source: Type): boolean {
    if (sameType(target, source)) return true;
    if (target.kind === 'optional') {
      if (source.kind === 'null') return true;
      if (source.kind === 'optional') return sameType(target.elem, source.elem);
      return sameType(target.elem, source);
    }
    return false;
  }

  /** Builds an arrow function value, checking parameters (annotated or contextual) and the body. */
  checkArrow(e: Expr & { kind: 'arrow' }, expectedParams?: Type[], expectedRet?: Type): Type {
    const savedFn = this.currentFn;
    const savedLoops = this.loopDepth;
    const savedBreak = this.breakables;
    const savedNarrow = new Map(this.narrowings);
    this.narrowings.clear();
    this.breakables = [];
    this.loopDepth = 0;
    this.pushScope();
    const paramTypes: Type[] = [];
    const decls: Decl[] = [];
    for (let i = 0; i < e.params.length; i++) {
      const p = e.params[i];
      let t: Type | undefined;
      if (p.typeNode) t = this.resolveTypeNode(p.typeNode);
      else if (expectedParams && i < expectedParams.length) t = expectedParams[i];
      if (p.typeNode && expectedParams && i < expectedParams.length && !sameType(expectedParams[i], t as Type)) {
        this.error(p, `arrow function parameter '${p.name}' must be ${typeToString(expectedParams[i])} here, got ${typeToString(t as Type)}`);
      }
      if (!t) {
        this.error(p, `arrow function parameter '${p.name}' needs a type annotation here (no expected type is known)`);
        t = ERROR_TYPE;
      }
      if (t.kind === 'void') {
        this.error(p, "arrow function parameter cannot be 'void'");
        t = ERROR_TYPE;
      }
      const d = this.allocDecl(p.name, t, 'param', p);
      p.decl = d;
      if (this.currentScope().has(p.name)) this.error(p, `duplicate parameter '${p.name}' in arrow function`);
      else this.currentScope().set(p.name, d);
      decls.push(d);
      paramTypes.push(t);
    }
    const tempFn: FnInfo = {
      name: '<arrow>', params: decls, returnType: expectedRet ?? primType('void'), body: [], pos: e, blood: '',
      calls: new Set(), directStdio: false, usesStdio: false, async: false,
    };
    this.currentFn = tempFn;
    let inferred: Type | undefined = expectedRet;
    if (e.exprBody) {
      const t = this.checkExpr(e.exprBody);
      if (expectedRet) {
        if (!this.assignableTo(expectedRet, t)) {
          this.error(e.exprBody, `arrow function must return ${typeToString(expectedRet)}, got ${typeToString(t)}`);
        }
        inferred = expectedRet;
      } else {
        inferred = t === undefined || t.kind === 'void' ? t : t;
      }
    } else {
      if (expectedRet) tempFn.returnType = expectedRet;
      else tempFn.arrowInferReturn = true;
      for (const st of e.body) this.checkStmt(st);
      if (tempFn.arrowInferReturn) {
        const inf = tempFn.inferredReturn ?? primType('void');
        if (inf.kind !== 'void' && !blockTerminates(e.body)) {
          this.error(e, 'missing return: arrow function must return a value on every path');
        }
        inferred = inf;
      } else {
        if ((expectedRet as Type).kind !== 'void' && !blockTerminates(e.body)) {
          this.error(e, 'missing return: arrow function must return a value on every path');
        }
        inferred = expectedRet;
      }
    }
    this.popScope();
    this.currentFn = savedFn;
    this.loopDepth = savedLoops;
    this.breakables = savedBreak;
    this.narrowings = savedNarrow;
    const result: Type = { kind: 'function', params: paramTypes, ret: inferred ?? primType('void') };
    e.ty = result;
    // Effects and calls inside an inline callback belong to the enclosing function (for Blood effects analysis).
    if (tempFn.directStdio) {
      if (savedFn) savedFn.directStdio = true;
      else this.topDirectStdio = true;
    }
    if (savedFn) {
      for (const c of tempFn.calls) savedFn.calls.add(c);
    } else {
      for (const c of tempFn.calls) this.topCalls.add(c);
    }
    return result;
  }

  /** Checks a callback argument for an array method: an arrow, or a variable/parameter of function type. */
  checkArrayCallback(expr: Expr, params: Type[], ret: Type | undefined, what: string): Type {
    if (expr.kind === 'arrow') {
      const t = this.checkArrow(expr, params, ret);
      return t;
    }
    if (expr.kind === 'ident' && this.fnMap.has(expr.name) && !this.lookup(expr.name)) {
      this.error(expr, `${what} expects an arrow function or a function-typed value here (top-level functions are not values; write (${params.map((_, i) => `p${i}`).join(', ')}) => ...)`);
      return ERROR_TYPE;
    }
    const t = this.checkExpr(expr);
    if (t.kind !== 'function') {
      this.error(expr, `${what} expects a callback function, got ${typeToString(t)}`);
      return ERROR_TYPE;
    }
    if (t.params.length !== params.length) {
      this.error(expr, `${what} callback expects ${params.length} parameter${params.length === 1 ? '' : 's'} (${params.map(typeToString).join(', ')}), got ${t.params.length}`);
    }
    for (let i = 0; i < Math.min(t.params.length, params.length); i++) {
      if (!sameType(t.params[i], params[i])) {
        this.error(expr, `${what} callback parameter ${i + 1} must be ${typeToString(params[i])}, got ${typeToString(t.params[i])}`);
      }
    }
    if (ret && !this.assignableTo(ret, t.ret)) {
      this.error(expr, `${what} callback must return ${typeToString(ret)}, got ${typeToString(t.ret)}`);
    }
    return t;
  }

  /** New array methods (Phase 13): pop/shift/unshift/slice/concat/reverse/indexOf/includes + callback pipelines. */
  checkArrayMethod(e: Expr & { kind: 'call' }, prop: string, recv: Type & { kind: 'array' }, obj: Expr): Type | null {
    const elem = recv.elem;
    const finish = (t: Type): Type => {
      e.builtin = 'array';
      e.webProp = prop;
      return t;
    };
    const args = (n: number): boolean => {
      if (e.args.length !== n) {
        this.error(e, `'${prop}' expects ${n} argument${n === 1 ? '' : 's'}, got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return false;
      }
      return true;
    };
    const numArg = (i: number): void => {
      const t = this.checkExprWithExpected(e.args[i], primType('number'));
      if (t.kind !== 'number') this.error(e.args[i], `argument ${i + 1} of '${prop}' must be number, got ${typeToString(t)}`);
    };
    const needsElem = (): boolean => {
      if (elem.kind === 'void') {
        this.error(e.callee, `cannot call '${prop}' on an array whose element type is not known (annotate the variable, e.g. let xs: string[] = [])`);
        for (const a of e.args) this.checkExpr(a);
        return false;
      }
      return true;
    };
    switch (prop) {
      case 'pop':
      case 'shift':
        if (!args(0) || !needsElem()) return ERROR_TYPE;
        this.checkWritableReceiver(obj, prop === 'pop' ? 'pop from' : 'shift from');
        return finish({ kind: 'optional', elem });
      case 'unshift':
        if (!args(1) || !needsElem()) return ERROR_TYPE;
        {
          const t = this.checkExprWithExpected(e.args[0], elem);
          if (!this.assignableTo(elem, t)) this.error(e.args[0], `cannot push a value of type ${typeToString(t)} onto an array of ${typeToString(elem)}`);
        }
        this.checkWritableReceiver(obj, 'unshift into');
        return finish(primType('void'));
      case 'reverse':
        if (!args(0)) return ERROR_TYPE;
        this.checkWritableReceiver(obj, 'reverse');
        return finish(primType('void'));
      case 'slice': {
        if (e.args.length !== 1 && e.args.length !== 2) {
          this.error(e, `'slice' expects 1 or 2 arguments (start[, end]), got ${e.args.length}`);
          for (const a of e.args) this.checkExpr(a);
          return finish(recv);
        }
        for (let i = 0; i < e.args.length; i++) numArg(i);
        return finish(recv);
      }
      case 'concat': {
        if (!args(1) || !needsElem()) return ERROR_TYPE;
        const other: Type = { kind: 'array', elem };
        const t = this.checkExprWithExpected(e.args[0], other);
        if (t.kind !== 'array' || !this.assignableTo(elem, t.elem)) this.error(e.args[0], `'concat' expects ${typeToString(other)}, got ${typeToString(t)}`);
        return finish(recv);
      }
      case 'indexOf':
      case 'includes': {
        if (!args(1) || !needsElem()) return ERROR_TYPE;
        if (!['number', 'float', 'string', 'boolean'].includes(elem.kind)) {
          this.error(e.callee, `'${prop}' supports arrays of number, float, string or boolean elements, got ${typeToString(elem)}`);
          return ERROR_TYPE;
        }
        const t = this.checkExprWithExpected(e.args[0], elem);
        if (!this.assignableTo(elem, t)) this.error(e.args[0], `argument 1 of '${prop}' must be ${typeToString(elem)}, got ${typeToString(t)}`);
        return finish(prop === 'indexOf' ? primType('number') : primType('boolean'));
      }
      case 'map': {
        if (!args(1) || !needsElem()) return ERROR_TYPE;
        const cb = this.checkArrayCallback(e.args[0], [elem], undefined, "'map'");
        if (cb.kind === 'function' && cb.ret.kind === 'void') {
          this.error(e.args[0], "'map' callback must return a value");
          return finish({ kind: 'array', elem: ERROR_TYPE });
        }
        const outElem = cb.kind === 'function' ? cb.ret : ERROR_TYPE;
        return finish({ kind: 'array', elem: outElem });
      }
      case 'filter': {
        if (!args(1) || !needsElem()) return ERROR_TYPE;
        this.checkArrayCallback(e.args[0], [elem], primType('boolean'), "'filter'");
        return finish(recv);
      }
      case 'forEach':
        if (!args(1) || !needsElem()) return ERROR_TYPE;
        this.checkArrayCallback(e.args[0], [elem], primType('void'), "'forEach'");
        return finish(primType('void'));
      case 'some':
      case 'every':
        if (!args(1) || !needsElem()) return ERROR_TYPE;
        this.checkArrayCallback(e.args[0], [elem], primType('boolean'), `'${prop}'`);
        return finish(primType('boolean'));
      case 'find':
        if (!args(1) || !needsElem()) return ERROR_TYPE;
        this.checkArrayCallback(e.args[0], [elem], primType('boolean'), "'find'");
        return finish({ kind: 'optional', elem });
      case 'findIndex':
        if (!args(1) || !needsElem()) return ERROR_TYPE;
        this.checkArrayCallback(e.args[0], [elem], primType('boolean'), "'findIndex'");
        return finish(primType('number'));
      case 'reduce': {
        if (!args(2) || !needsElem()) return ERROR_TYPE;
        const initT = this.checkExpr(e.args[1]);
        if (initT.kind === 'void') {
          this.error(e.args[1], "'reduce' initial value cannot be void");
          return finish(ERROR_TYPE);
        }
        const cb = this.checkArrayCallback(e.args[0], [initT, elem], undefined, "'reduce'");
        if (cb.kind === 'function' && !sameType(cb.ret, initT)) {
          this.error(e.args[0], `'reduce' callback must return ${typeToString(initT)} (the initial value type), got ${typeToString(cb.ret)}`);
        }
        return finish(initT);
      }
      case 'sort': {
        if (e.args.length > 1) {
          this.error(e, `'sort' expects 0 or 1 arguments (optional comparator), got ${e.args.length}`);
          for (const a of e.args) this.checkExpr(a);
        }
        if (e.args.length === 1) {
          if (!needsElem()) return ERROR_TYPE;
          this.checkArrayCallback(e.args[0], [elem, elem], primType('number'), "'sort'");
        } else {
          if (!needsElem()) return ERROR_TYPE;
          if (!['number', 'float', 'string', 'boolean'].includes(elem.kind)) {
            this.error(e, `'sort' without a comparator only supports arrays of number, float, string or boolean, got ${typeToString(elem)}; pass a comparator arrow`);
          }
        }
        this.checkWritableReceiver(obj, 'sort');
        return finish(primType('void'));
      }
      default:
        return null;
    }
  }

  checkMapMethod(e: Expr & { kind: 'call' }, prop: string, recv: Type & { kind: 'map' }, obj: Expr): Type {
    const finish = (t: Type): Type => {
      e.builtin = 'map';
      e.webProp = prop;
      return t;
    };
    const strArg = (i: number, label: string): boolean => {
      const t = this.checkExprWithExpected(e.args[i], primType('string'));
      if (t.kind !== 'string') this.error(e.args[i], `argument ${i + 1} of '${label}' must be string, got ${typeToString(t)}`);
      return t.kind === 'string';
    };
    const arity = (n: number): boolean => {
      if (e.args.length !== n) {
        this.error(e, `'${prop}' expects ${n} argument${n === 1 ? '' : 's'}, got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return false;
      }
      return true;
    };
    switch (prop) {
      case 'get':
        if (!arity(1)) return ERROR_TYPE;
        strArg(0, prop);
        return finish({ kind: 'optional', elem: recv.value });
      case 'has':
        if (!arity(1)) return ERROR_TYPE;
        strArg(0, prop);
        return finish(primType('boolean'));
      case 'set':
        if (!arity(2)) return ERROR_TYPE;
        strArg(0, prop);
        {
          const t = this.checkExprWithExpected(e.args[1], recv.value);
          if (!this.assignableTo(recv.value, t)) this.error(e.args[1], `Map value must be ${typeToString(recv.value)}, got ${typeToString(t)}`);
        }
        this.checkWritableReceiver(obj, 'modify');
        return finish(primType('void'));
      case 'delete':
        if (!arity(1)) return ERROR_TYPE;
        strArg(0, prop);
        this.checkWritableReceiver(obj, 'modify');
        return finish(primType('boolean'));
      case 'clear':
        if (!arity(0)) return ERROR_TYPE;
        this.checkWritableReceiver(obj, 'modify');
        return finish(primType('void'));
      case 'keys':
        if (!arity(0)) return ERROR_TYPE;
        return finish({ kind: 'array', elem: primType('string') });
      case 'values':
        if (!arity(0)) return ERROR_TYPE;
        return finish({ kind: 'array', elem: recv.value });
      default:
        this.error(e.callee, `Map has no method '${prop}' (available: get, set, has, delete, clear, keys, values, and .size)`);
        for (const a of e.args) this.checkExpr(a);
        return ERROR_TYPE;
    }
  }

  checkSetMethod(e: Expr & { kind: 'call' }, prop: string, obj: Expr): Type {
    const finish = (t: Type): Type => {
      e.builtin = 'set';
      e.webProp = prop;
      return t;
    };
    const strArg = (i: number, label: string): void => {
      const t = this.checkExprWithExpected(e.args[i], primType('string'));
      if (t.kind !== 'string') this.error(e.args[i], `argument ${i + 1} of '${label}' must be string, got ${typeToString(t)}`);
    };
    const arity = (n: number): boolean => {
      if (e.args.length !== n) {
        this.error(e, `'${prop}' expects ${n} argument${n === 1 ? '' : 's'}, got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return false;
      }
      return true;
    };
    switch (prop) {
      case 'add':
        if (!arity(1)) return ERROR_TYPE;
        strArg(0, prop);
        this.checkWritableReceiver(obj, 'modify');
        return finish(primType('void'));
      case 'has':
        if (!arity(1)) return ERROR_TYPE;
        strArg(0, prop);
        return finish(primType('boolean'));
      case 'delete':
        if (!arity(1)) return ERROR_TYPE;
        strArg(0, prop);
        this.checkWritableReceiver(obj, 'modify');
        return finish(primType('boolean'));
      case 'clear':
        if (!arity(0)) return ERROR_TYPE;
        this.checkWritableReceiver(obj, 'modify');
        return finish(primType('void'));
      case 'values':
        if (!arity(0)) return ERROR_TYPE;
        return finish({ kind: 'array', elem: primType('string') });
      default:
        this.error(e.callee, `Set has no method '${prop}' (available: add, has, delete, clear, values, and .size)`);
        for (const a of e.args) this.checkExpr(a);
        return ERROR_TYPE;
    }
  }

  checkWritableReceiver(recv: Expr, action: string): void {
    switch (recv.kind) {
      case 'ident': {
        const decl = recv.decl ?? this.lookup(recv.name);
        if (!decl) return;
        if (this.narrowings.has(decl.id)) {
          this.error(recv, `cannot ${action} '${recv.name}' inside a narrowed branch yet (it is read-only here)`);
          return;
        }
        if (decl.declKind !== 'let') {
          this.error(recv, `cannot ${action} '${recv.name}': ${decl.declKind === 'const' ? 'it is declared with const' : decl.declKind === 'param' ? 'parameters are read-only in v0.1' : 'for...of bindings are read-only in v0.1'}`);
        }
        return;
      }
      case 'member':
      case 'index':
        this.checkWritableReceiver(recv.kind === 'member' ? recv.object : recv.object, action);
        return;
      default:
        this.error(recv, `cannot ${action}: the array must be stored in a mutable local variable in v0.1`);
    }
  }

  checkMathCall(e: Expr & { kind: 'call' }, prop: string): Type {
    const arg = (i: number, expected: Type, what: string): Type => {
      const t = this.checkExprWithExpected(e.args[i], expected);
      if (t.kind !== expected.kind) this.error(e.args[i], `argument ${i + 1} of 'Math.${prop}' must be ${what}, got ${typeToString(t)}`);
      return t;
    };
    const checkArgCount = (n: number): boolean => {
      if (e.args.length !== n) {
        this.error(e, `'Math.${prop}' expects ${n} argument${n === 1 ? '' : 's'}, got ${e.args.length}`);
        return false;
      }
      return true;
    };
    const finish = (ret: Type): Type => {
      e.builtin = 'math';
      e.webProp = prop;
      return ret;
    };
    if (prop === 'abs') {
      if (!checkArgCount(1)) {
        for (const a of e.args) this.checkExpr(a);
        return ERROR_TYPE;
      }
      const t = this.checkExpr(e.args[0]);
      if (t.kind === 'number' || t.kind === 'float') return finish(t);
      this.error(e.args[0], `argument 1 of 'Math.abs' must be number or float, got ${typeToString(t)}`);
      return ERROR_TYPE;
    }
    if (prop === 'min' || prop === 'max') {
      if (!checkArgCount(2)) {
        for (const a of e.args) this.checkExpr(a);
        return ERROR_TYPE;
      }
      const a0 = this.checkExpr(e.args[0]);
      const a1 = this.checkExprWithExpected(e.args[1], a0);
      if ((a0.kind !== 'number' && a0.kind !== 'float') || a0.kind !== a1.kind) {
        this.error(e, `'Math.${prop}' needs two numbers or two floats, got ${typeToString(a0)} and ${typeToString(a1)}`);
        return ERROR_TYPE;
      }
      return finish(a0);
    }
    if (prop === 'sqrt' || prop === 'floor' || prop === 'ceil' || prop === 'round' || prop === 'sin' || prop === 'cos' || prop === 'tan' || prop === 'trunc') {
      if (checkArgCount(1)) return finish(arg(0, primType('float'), 'float'));
      for (const a of e.args) this.checkExpr(a);
      return ERROR_TYPE;
    }
    if (prop === 'pow') {
      if (checkArgCount(2)) {
        arg(0, primType('float'), 'float');
        arg(1, primType('float'), 'float');
        return finish(primType('float'));
      }
      for (const a of e.args) this.checkExpr(a);
      return ERROR_TYPE;
    }
    if (prop === 'random') {
      if (checkArgCount(0)) return finish(primType('float'));
      for (const a of e.args) this.checkExpr(a);
      return ERROR_TYPE;
    }
    this.error(e.callee, `unknown Math function 'Math.${prop}' (available: abs, min, max, pow, sqrt, floor, ceil, round, trunc, sin, cos, tan, random)`);
    for (const a of e.args) this.checkExpr(a);
    return ERROR_TYPE;
  }

  checkStringMethod(e: Expr & { kind: 'call' }, prop: string): Type {
    const finish = (ret: Type): Type => {
      e.builtin = 'string';
      e.webProp = prop;
      return ret;
    };
    const strArgs = (n: number): boolean => {
      if (e.args.length !== n) {
        this.error(e, `'${prop}' expects ${n} argument${n === 1 ? '' : 's'}, got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return false;
      }
      for (let i = 0; i < n; i++) {
        const t = this.checkExprWithExpected(e.args[i], primType('string'));
        if (t.kind !== 'string') this.error(e.args[i], `argument ${i + 1} of '${prop}' must be string, got ${typeToString(t)}`);
      }
      return true;
    };
    if (prop === 'trim') {
      if (strArgs(0)) return finish(primType('string'));
      return ERROR_TYPE;
    }
    if (prop === 'startsWith' || prop === 'endsWith' || prop === 'contains') {
      if (strArgs(1)) return finish(primType('boolean'));
      return ERROR_TYPE;
    }
    if (prop === 'indexOf') {
      if (strArgs(1)) return finish(primType('number'));
      return ERROR_TYPE;
    }
    if (prop === 'replace') {
      if (strArgs(2)) return finish(primType('string'));
      return ERROR_TYPE;
    }
    if (prop === 'split') {
      if (strArgs(1)) return finish({ kind: 'array', elem: primType('string') });
      return ERROR_TYPE;
    }
    if (prop === 'toUpperCase' || prop === 'toLowerCase' || prop === 'trimStart' || prop === 'trimEnd') {
      if (e.args.length !== 0) {
        this.error(e, `'${prop}' expects 0 arguments, got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return ERROR_TYPE;
      }
      return finish(primType('string'));
    }
    if (prop === 'slice') {
      if (e.args.length !== 1 && e.args.length !== 2) {
        this.error(e, `'slice' expects 1 or 2 arguments (start[, end]), got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return ERROR_TYPE;
      }
      for (let i = 0; i < e.args.length; i++) {
        const t = this.checkExprWithExpected(e.args[i], primType('number'));
        if (t.kind !== 'number') this.error(e.args[i], `argument ${i + 1} of 'slice' must be number, got ${typeToString(t)}`);
      }
      return finish(primType('string'));
    }
    if (prop === 'charAt' || prop === 'repeat') {
      if (e.args.length !== 1) {
        this.error(e, `'${prop}' expects 1 argument (number), got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return ERROR_TYPE;
      }
      const t = this.checkExprWithExpected(e.args[0], primType('number'));
      if (t.kind !== 'number') this.error(e.args[0], `argument 1 of '${prop}' must be number, got ${typeToString(t)}`);
      return finish(primType('string'));
    }
    if (prop === 'padStart' || prop === 'padEnd') {
      if (e.args.length !== 2) {
        this.error(e, `'${prop}' expects 2 arguments (length, pad string), got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return ERROR_TYPE;
      }
      const t0 = this.checkExprWithExpected(e.args[0], primType('number'));
      if (t0.kind !== 'number') this.error(e.args[0], `argument 1 of '${prop}' must be number, got ${typeToString(t0)}`);
      const t1 = this.checkExprWithExpected(e.args[1], primType('string'));
      if (t1.kind !== 'string') this.error(e.args[1], `argument 2 of '${prop}' must be string, got ${typeToString(t1)}`);
      return finish(primType('string'));
    }
    this.error(e.callee, `string has no method '${prop}' in BloodScript v0.1 (available: trim, trimStart, trimEnd, startsWith, endsWith, contains, indexOf, replace, split, slice, charAt, repeat, padStart, padEnd, toUpperCase, toLowerCase, length)`);
    for (const a of e.args) this.checkExpr(a);
    return ERROR_TYPE;
  }

  checkStringBuiltinArgs(e: Expr & { kind: 'call' }, label: string, want: ('string' | 'number' | 'boolean')[]): void {
    if (e.args.length !== want.length) {
      this.error(e, `'${label}' expects ${want.length} argument${want.length === 1 ? '' : 's'}, got ${e.args.length}`);
    }
    const count = Math.min(e.args.length, want.length);
    for (let i = 0; i < count; i++) {
      const expected = primType(want[i] as 'string' | 'number' | 'boolean');
      const at = this.checkExprWithExpected(e.args[i], expected);
      if (at.kind !== want[i]) this.error(e.args[i], `argument ${i + 1} of '${label}' must be ${want[i]}, got ${typeToString(at)}`);
    }
    for (let i = count; i < e.args.length; i++) this.checkExpr(e.args[i]);
  }

  checkReqCall(e: Expr & { kind: 'call' }, prop: string): Type {
    if (!this.server) {
      this.error(e, REQ_HINT);
      for (const a of e.args) this.checkExpr(a);
      return ERROR_TYPE;
    }
    const argc = REQ_FUNCS[prop];
    if (argc === undefined) {
      this.error(e.callee, `unknown request function 'req.${prop}' (available: ${Object.keys(REQ_FUNCS).join(', ')})`);
      for (const a of e.args) this.checkExpr(a);
      return ERROR_TYPE;
    }
    this.checkStringBuiltinArgs(e, `req.${prop}`, argc === 0 ? [] : ['string']);
    e.builtin = 'server';
    e.webProp = `req.${prop}`;
    return prop === 'file' ? primType('bytes') : primType('string');
  }

  checkResCall(e: Expr & { kind: 'call' }, prop: string): Type {
    if (!this.server) {
      this.error(e, RES_HINT);
      for (const a of e.args) this.checkExpr(a);
      return ERROR_TYPE;
    }
    if (prop === 'cookie') {
      // res.cookie(name, value[, { secure: true, httpOnly: true, sameSite: "Lax"|"Strict"|"None", maxAge: seconds, path: "/" }])
      if (e.args.length !== 2 && e.args.length !== 3) {
        this.error(e, `'res.cookie' expects 2 or 3 arguments (name, value[, options]), got ${e.args.length}`);
      }
      for (let i = 0; i < Math.min(2, e.args.length); i++) {
        const at = this.checkExprWithExpected(e.args[i], primType('string'));
        if (at.kind !== 'string') this.error(e.args[i], `argument ${i + 1} of 'res.cookie' must be string, got ${typeToString(at)}`);
      }
      if (e.args.length === 3) {
        const opt = e.args[2];
        if (opt.kind !== 'object') {
          this.error(opt, "argument 3 of 'res.cookie' must be an object literal like { secure: true, sameSite: \"Strict\" }");
          this.checkExpr(opt);
        } else {
          const allowed = ['secure', 'httpOnly', 'sameSite', 'maxAge', 'path'];
          for (const f of opt.fields) {
            if (!allowed.includes(f.name)) {
              this.error(f, `unknown cookie option '${f.name}' (available: ${allowed.join(', ')})`);
              this.checkExpr(f.value);
              continue;
            }
            if (f.name === 'secure' || f.name === 'httpOnly') {
              if (f.value.kind !== 'boolean') this.error(f.value, `cookie option '${f.name}' must be true or false`);
            } else if (f.name === 'sameSite') {
              if (f.value.kind !== 'string' || !['Lax', 'Strict', 'None'].includes(f.value.value)) {
                this.error(f.value, "cookie option 'sameSite' must be \"Lax\", \"Strict\" or \"None\"");
              }
            } else if (f.name === 'maxAge') {
              if (f.value.kind !== 'number') this.error(f.value, "cookie option 'maxAge' must be a number (seconds)");
            } else if (f.name === 'path') {
              if (f.value.kind !== 'string') this.error(f.value, "cookie option 'path' must be a string literal");
            }
          }
        }
      }
      e.builtin = 'server';
      e.webProp = 'res.cookie';
      return primType('void');
    }
    if (prop === 'bytes') {
      // res.bytes(data, contentType): send raw bytes (images, uploads, files) with a content type.
      if (e.args.length !== 2) {
        this.error(e, `'res.bytes' expects 2 arguments (data, content type), got ${e.args.length}`);
      }
      for (let i = 0; i < e.args.length; i++) {
        const want = i === 0 ? primType('bytes') : primType('string');
        const at = this.checkExprWithExpected(e.args[i], want);
        if (at.kind !== want.kind) this.error(e.args[i], `argument ${i + 1} of 'res.bytes' must be ${typeToString(want)}, got ${typeToString(at)}`);
      }
      e.builtin = 'server';
      e.webProp = 'res.bytes';
      return primType('void');
    }
    if (prop === 'redirect') {
      if (e.args.length !== 1 && e.args.length !== 2) {
        this.error(e, `'res.redirect' expects 1 or 2 arguments (url[, status]), got ${e.args.length}`);
      }
      if (e.args.length >= 1) {
        const at = this.checkExprWithExpected(e.args[0], primType('string'));
        if (at.kind !== 'string') this.error(e.args[0], `argument 1 of 'res.redirect' must be string, got ${typeToString(at)}`);
      }
      if (e.args.length >= 2) {
        const at = this.checkExprWithExpected(e.args[1], primType('number'));
        if (at.kind !== 'number') this.error(e.args[1], `argument 2 of 'res.redirect' must be number (an HTTP status such as 302 or 303), got ${typeToString(at)}`);
      }
      for (let i = 2; i < e.args.length; i++) this.checkExpr(e.args[i]);
      e.builtin = 'server';
      e.webProp = 'res.redirect';
      return primType('void');
    }
    const want = RES_FUNCS[prop];
    if (!want) {
      this.error(e.callee, `unknown response function 'res.${prop}' (available: ${Object.keys(RES_FUNCS).join(', ')})`);
      for (const a of e.args) this.checkExpr(a);
      return ERROR_TYPE;
    }
    this.checkStringBuiltinArgs(e, `res.${prop}`, want);
    e.builtin = 'server';
    e.webProp = `res.${prop}`;
    return primType('void');
  }

  checkSessionCall(e: Expr & { kind: 'call' }, prop: string): Type {
    if (!this.server) {
      this.error(e, "'session' is only available in server mode (bloodscript serve or build --target server)");
      for (const a of e.args) this.checkExpr(a);
      return ERROR_TYPE;
    }
    if (prop === 'get') {
      this.checkStringBuiltinArgs(e, 'session.get', ['string']);
      e.builtin = 'server';
      e.webProp = 'session.get';
      return primType('string');
    }
    if (prop === 'set') {
      this.checkStringBuiltinArgs(e, 'session.set', ['string', 'string']);
      e.builtin = 'server';
      e.webProp = 'session.set';
      return primType('void');
    }
    if (prop === 'destroy') {
      this.checkStringBuiltinArgs(e, 'session.destroy', []);
      e.builtin = 'server';
      e.webProp = 'session.destroy';
      return primType('void');
    }
    this.error(e.callee, `unknown session function 'session.${prop}' (available: get, set, destroy)`);
    for (const a of e.args) this.checkExpr(a);
    return ERROR_TYPE;
  }

  checkServerGlobalCall(e: Expr & { kind: 'call' }, name: string): Type {
    const lit = (i: number, what: string): string | null => {
      const a = e.args[i];
      if (!a) return null;
      if (a.kind !== 'string') {
        this.error(a, `${name}() ${what} must be a string literal`);
        return null;
      }
      return a.value;
    };
    // Internal output builtins used by generated .bhtml page code (<?blood= / <?blood!= echoes).
    if (name === '__bs_bhtml_raw' || name === '__bs_bhtml_esc') {
      if (e.args.length !== 1) {
        this.error(e, `'${name}' expects 1 argument, got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return primType('string');
      }
      const t = this.checkExpr(e.args[0]);
      if (!(t.kind === 'string' || t.kind === 'number' || t.kind === 'float' || t.kind === 'boolean')) {
        const syntax = name === '__bs_bhtml_esc' ? '<?blood= ... <blood?>' : '<?blood!= ... <blood?>';
        this.error(e.args[0], `${syntax} cannot output a value of type ${typeToString(t)} (only number, float, string, boolean)`);
      }
      e.builtin = 'server';
      e.webProp = name;
      return primType('string');
    }
    if (name === 'route') {
      if (this.currentFn) this.error(e, "'route' can only be used at the top level of a server program");
      if (e.args.length !== 3) {
        this.error(e, `'route' expects 3 arguments (method, pattern, handler), got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return primType('void');
      }
      const method = lit(0, 'method');
      const pattern = lit(1, 'pattern');
      if (method !== null) {
        const m = method.toUpperCase();
        if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', '*'].includes(m)) {
          this.error(e.args[0], `unsupported route method '${method}' (use GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS or *)`);
        }
      }
      if (pattern !== null && !pattern.startsWith('/')) {
        this.error(e.args[1], `route pattern must start with '/' (got '${pattern}')`);
      }
      const h = e.args[2];
      if (h.kind !== 'ident') {
        this.error(h, "route() expects the name of a top-level handler function with no parameters and no return value as its third argument");
        return primType('void');
      }
      const fn = this.fnMap.get(h.name);
      if (!fn) {
        this.error(h, `unknown route handler function '${h.name}'`);
      } else if (fn.params.length !== 0 || fn.returnType.kind !== 'void') {
        this.error(h, `route handler '${fn.name}' must take no parameters and return void (declare it as function ${fn.name}(): void)`);
      } else if (method !== null && pattern !== null) {
        e.route = { method: method.toUpperCase(), pattern, handler: fn };
      }
      e.builtin = 'server';
      e.webProp = 'route';
      return primType('void');
    }
    if (name === 'listen') {
      if (this.currentFn) this.error(e, "'listen' can only be used at the top level of a server program");
      this.checkStringBuiltinArgs(e, 'listen', ['number']);
      e.builtin = 'server';
      e.webProp = 'listen';
      return primType('void');
    }
    if (name === 'dbOpen') {
      if (this.currentFn) this.error(e, "'dbOpen' can only be used at the top level of a server program");
      if (this.dbPath !== null) this.error(e, "'dbOpen' can only be called once per server program");
      if (e.args.length !== 1) {
        this.error(e, `'dbOpen' expects 1 argument (database file path), got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
      } else {
        const p = lit(0, 'path');
        if (p !== null) this.dbPath = p;
      }
      e.builtin = 'server';
      e.webProp = 'dbOpen';
      return primType('void');
    }
    if (name === 'dbExec' || name === 'dbQuery' || name === 'dbScript') {
      if (!this.firstDbUsePos) this.firstDbUsePos = e;
      const strArr: Type = { kind: 'array', elem: primType('string') };
      if (name === 'dbScript') {
        if (e.args.length !== 1) {
          this.error(e, `'dbScript' expects 1 argument (SQL text), got ${e.args.length}`);
          for (const a of e.args) this.checkExpr(a);
        } else {
          const t = this.checkExprWithExpected(e.args[0], primType('string'));
          if (t.kind !== 'string') this.error(e.args[0], `argument 1 of 'dbScript' must be string, got ${typeToString(t)}`);
        }
        e.builtin = 'server';
        e.webProp = 'dbScript';
        return primType('boolean');
      }
      if (name === 'dbExec') {
        if (e.args.length !== 2) {
          this.error(e, `'dbExec' expects 2 arguments (SQL text, params string[]), got ${e.args.length}`);
          for (const a of e.args) this.checkExpr(a);
        } else {
          const t0 = this.checkExprWithExpected(e.args[0], primType('string'));
          if (t0.kind !== 'string') this.error(e.args[0], `argument 1 of 'dbExec' must be string, got ${typeToString(t0)}`);
          const t1 = this.checkExprWithExpected(e.args[1], strArr);
          if (t1.kind !== 'array' || t1.elem.kind !== 'string') this.error(e.args[1], `argument 2 of 'dbExec' must be string[], got ${typeToString(t1)}`);
        }
        e.builtin = 'server';
        e.webProp = 'dbExec';
        return primType('number');
      }
      // dbQuery(sql, params, rowShape)
      if (e.args.length !== 3) {
        this.error(e, `'dbQuery' expects 3 arguments (SQL text, params string[], row shape object), got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return ERROR_TYPE;
      }
      const t0 = this.checkExprWithExpected(e.args[0], primType('string'));
      if (t0.kind !== 'string') this.error(e.args[0], `argument 1 of 'dbQuery' must be string, got ${typeToString(t0)}`);
      const t1 = this.checkExprWithExpected(e.args[1], strArr);
      if (t1.kind !== 'array' || t1.elem.kind !== 'string') this.error(e.args[1], `argument 2 of 'dbQuery' must be string[], got ${typeToString(t1)}`);
      const shapeArg = e.args[2];
      const t2 = this.checkExpr(shapeArg);
      if (shapeArg.kind !== 'object' || t2.kind !== 'object' || !shapeArg.obj) {
        this.error(shapeArg, `argument 3 of 'dbQuery' must be an object literal describing the row fields, for example { id: 0, name: "" }`);
        e.builtin = 'server';
        e.webProp = 'dbQuery';
        return ERROR_TYPE;
      }
      for (const f of t2.fields) {
        if (f.type.kind !== 'number' && f.type.kind !== 'float' && f.type.kind !== 'string' && f.type.kind !== 'boolean') {
          this.error(shapeArg, `dbQuery row field '${f.name}' must be number, float, string or boolean, got ${typeToString(f.type)}`);
        }
      }
      e.dbShape = shapeArg.obj;
      e.builtin = 'server';
      e.webProp = 'dbQuery';
      return { kind: 'array', elem: t2 };
    }
    if (name === 'fileRead') {
      this.checkStringBuiltinArgs(e, 'fileRead', ['string', 'string']);
      e.builtin = 'server';
      e.webProp = 'fileRead';
      return primType('string');
    }
    if (name === 'fileWrite') {
      this.checkStringBuiltinArgs(e, 'fileWrite', ['string', 'string']);
      e.builtin = 'server';
      e.webProp = 'fileWrite';
      return primType('void');
    }
    const spec = SERVER_GLOBAL_FUNCS[name];
    if (spec) {
      if (e.args.length !== spec.args.length) {
        this.error(e, `'${name}' expects ${spec.args.length} argument${spec.args.length === 1 ? '' : 's'}, got ${e.args.length}`);
      }
      const count = Math.min(e.args.length, spec.args.length);
      for (let i = 0; i < count; i++) {
        const expected = primType(spec.args[i] as 'string' | 'number' | 'boolean' | 'bytes');
        const at = this.checkExprWithExpected(e.args[i], expected);
        if (at.kind !== spec.args[i]) this.error(e.args[i], `argument ${i + 1} of '${name}' must be ${spec.args[i]}, got ${typeToString(at)}`);
      }
      for (let i = count; i < e.args.length; i++) this.checkExpr(e.args[i]);
      e.builtin = 'server';
      e.webProp = name;
      return primType(spec.ret as 'string' | 'number' | 'boolean' | 'void' | 'bytes');
    }
    if (name === 'static') {
      if (this.currentFn) this.error(e, "'static' can only be used at the top level of a server program");
      if (e.args.length !== 2) {
        this.error(e, `'static' expects 2 arguments (url prefix, directory), got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return primType('void');
      }
      const prefix = lit(0, 'prefix');
      const dir = lit(1, 'directory');
      if (prefix !== null && !prefix.startsWith('/')) {
        this.error(e.args[0], `static() prefix must start with '/' (got '${prefix}')`);
      }
      e.builtin = 'server';
      e.webProp = 'static';
      return primType('void');
    }
    // page(path.bhtml): render a .bhtml page (full BloodScript islands in HTML)
    if (name === 'page') {
      if (this.currentFn === null) {
        this.error(e, "'page' can only be used inside a function (for example a route handler)");
      }
      if (e.args.length !== 1) {
        this.error(e, `'page' expects 1 argument (a .bhtml file), got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return primType('string');
      }
      const arg = e.args[0];
      const file = lit(0, 'path');
      if (file !== null && this.serverBaseDir) {
        if (!/\.bhtml$/i.test(file)) {
          this.error(arg, `page() path must end with .bhtml (got '${file}')`);
        } else {
          const resolved = resolvePagePath(this.serverBaseDir, file);
          if (!fs.existsSync(resolved.abs) || !fs.statSync(resolved.abs).isFile()) {
            this.error(arg, `page file not found: '${file}' (looked in ${this.serverBaseDir})`);
          } else {
            const fn = this.fnMap.get(resolved.fnName);
            if (!fn) {
              this.error(arg, `page '${file}' could not be compiled (the generated page function is missing)`);
            } else if (this.currentFn) {
              e.fn = fn;
              this.currentFn.calls.add(fn.name);
            }
          }
        }
      }
      e.builtin = 'server';
      e.webProp = 'page';
      return primType('string');
    }
    // render(templatePath, data)
    if (e.args.length !== 2) {
      this.error(e, `'render' expects 2 arguments (template file, data object), got ${e.args.length}`);
      for (const a of e.args) this.checkExpr(a);
      return primType('string');
    }
    const file = lit(0, 'template path');
    const dataType = this.checkExpr(e.args[1]);
    let ok = true;
    if (dataType.kind !== 'object') {
      this.error(e.args[1], `render() data must be an object literal like { name: name }, got ${typeToString(dataType)}`);
      ok = false;
    }
    if (file !== null && ok && dataType.kind === 'object' && this.serverBaseDir) {
      const filePath = path.resolve(this.serverBaseDir, file);
      if (!fs.existsSync(filePath)) {
        this.error(e.args[0], `template file not found: '${file}' (looked in ${this.serverBaseDir})`);
      } else {
        const src = fs.readFileSync(filePath, 'utf8');
        const compiled = compileTemplate(src, dataType);
        if (compiled.errors.length > 0) {
          for (const te of compiled.errors) {
            this.error(e, `template ${file}:${te.line}:${te.col}: ${te.message}`);
          }
        } else {
          e.tpl = { file, dataType, nodes: compiled.nodes };
        }
      }
    }
    e.builtin = 'server';
    e.webProp = 'render';
    return primType('string');
  }

  checkDomCall(e: Expr & { kind: 'call' }, prop: string): Type {
    if (!this.web) {
      this.error(e, WEB_API_HINT);
      for (let i = 0; i < e.args.length; i++) {
        const a = e.args[i];
        // Do not pile on "function cannot be used as a value" for a dom.on handler name.
        if (prop === 'on' && i === 2 && a.kind === 'ident' && this.fnMap.has(a.name)) continue;
        this.checkExpr(a);
      }
      return ERROR_TYPE;
    }
    if (prop === 'on') {
      if (e.args.length !== 3) {
        this.error(e, `'dom.on' expects 3 arguments (id, event, handler), got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return primType('void');
      }
      const at0 = this.checkExprWithExpected(e.args[0], primType('string'));
      if (at0.kind !== 'string') this.error(e.args[0], `argument 1 of 'dom.on' must be string, got ${typeToString(at0)}`);
      const at1 = this.checkExprWithExpected(e.args[1], primType('string'));
      if (at1.kind !== 'string') this.error(e.args[1], `argument 2 of 'dom.on' must be string, got ${typeToString(at1)}`);
      const fn = this.resolveHandlerName(e.args[2], "dom.on expects the name of a top-level function as its third argument (for example dom.on(\"btn\", \"click\", onSave))");
      if (fn && this.checkEventHandler(fn, e.args[2], `event handler '${fn.name}' must take no parameters and return void (or take one Event parameter and/or return Promise<void>)`)) {
        e.handler = fn;
        e.withEvent = fn.params.length === 1;
        e.builtin = 'dom';
        e.webProp = 'on';
      }
      return primType('void');
    }
    const sig = DOM_FUNCS[prop];
    if (!sig) {
      this.error(e.callee, `unknown web API 'dom.${prop}' (available: ${Object.keys(DOM_FUNCS).sort().join(', ')}, on)`);
      for (const a of e.args) this.checkExpr(a);
      return ERROR_TYPE;
    }
    if (e.args.length !== sig.params.length) {
      this.error(e, `'dom.${prop}' expects ${sig.params.length} argument${sig.params.length === 1 ? '' : 's'}, got ${e.args.length}`);
    }
    const count = Math.min(e.args.length, sig.params.length);
    for (let i = 0; i < count; i++) {
      const want = sig.params[i];
      const expected = this.domType(want);
      const at = this.checkExprWithExpected(e.args[i], expected);
      if (!this.domTypeMatches(at, want)) {
        this.error(e.args[i], `argument ${i + 1} of 'dom.${prop}' must be ${typeToString(expected)}, got ${typeToString(at)}`);
      }
    }
    for (let i = count; i < e.args.length; i++) this.checkExpr(e.args[i]);
    e.builtin = 'dom';
    e.webProp = prop;
    return sig.ret === 'void' ? primType('void') : this.domType(sig.ret as DomArgKind | 'element[]');
  }

  domType(kind: DomArgKind | DomRetKind): Type {
    if (kind === 'element') return { kind: 'element' };
    if (kind === 'element[]') return { kind: 'array', elem: { kind: 'element' } };
    if (kind === 'string[]') return { kind: 'array', elem: primType('string') };
    if (kind === 'json') return { kind: 'json' };
    if (kind === 'void') return primType('void');
    return primType(kind as 'string' | 'boolean' | 'number');
  }

  domTypeMatches(t: Type, kind: DomArgKind): boolean {
    if (kind === 'element') return t.kind === 'element';
    if (kind === 'element[]') return t.kind === 'array' && t.elem.kind === 'element';
    return t.kind === kind;
  }

  resolveHandlerName(expr: Expr, message: string): FnInfo | null {
    if (expr.kind !== 'ident') {
      this.error(expr, message);
      return null;
    }
    const fn = this.fnMap.get(expr.name);
    if (!fn) {
      this.error(expr, `unknown event handler function '${expr.name}'`);
      return null;
    }
    return fn;
  }

  /** A handler must be a top-level function taking no parameters (or one `Event`), returning void or Promise<void>. */
  checkEventHandler(fn: FnInfo, pos: Pos, message: string, allowEventParam = true): boolean {
    const paramsOk = fn.params.length === 0 || (allowEventParam && fn.params.length === 1 && fn.params[0].type.kind === 'event');
    const retOk = fn.returnType.kind === 'void' || (fn.returnType.kind === 'promise' && fn.returnType.elem.kind === 'void');
    if (!paramsOk || !retOk) {
      this.error(pos, message);
      return false;
    }
    return true;
  }

  checkElementMethodCall(e: Expr & { kind: 'call' }, prop: string): Type {
    if (prop === 'on') {
      if (e.args.length !== 2) {
        this.error(e, `'element.on' expects 2 arguments (event, handler), got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return primType('void');
      }
      const ev = this.checkExprWithExpected(e.args[0], primType('string'));
      if (ev.kind !== 'string') this.error(e.args[0], `argument 1 of 'element.on' must be string, got ${typeToString(ev)}`);
      const fn = this.resolveHandlerName(e.args[1], "element.on expects the name of a top-level function as its second argument (for example item.on(\"click\", onRowClick))");
      if (fn && this.checkEventHandler(fn, e.args[1], `event handler '${fn.name}' must take no parameters and return void (or take one Event parameter and/or return Promise<void>)`)) {
        e.handler = fn;
        e.withEvent = fn.params.length === 1;
        e.builtin = 'element';
        e.webProp = 'on';
      }
      return primType('void');
    }
    const sig = ELEMENT_METHODS[prop];
    if (!sig) {
      this.error(e.callee, `element has no method '${prop}' (available: ${Object.keys(ELEMENT_METHODS).sort().join(', ')}, on)`);
      for (const a of e.args) this.checkExpr(a);
      return ERROR_TYPE;
    }
    if (e.args.length !== sig.params.length) {
      this.error(e, `'${prop}' expects ${sig.params.length} argument${sig.params.length === 1 ? '' : 's'}, got ${e.args.length}`);
    }
    const count = Math.min(e.args.length, sig.params.length);
    for (let i = 0; i < count; i++) {
      const want = sig.params[i];
      const expected = this.domType(want);
      const at = this.checkExprWithExpected(e.args[i], expected);
      if (!this.domTypeMatches(at, want)) {
        this.error(e.args[i], `argument ${i + 1} of '${prop}' must be ${typeToString(expected)}, got ${typeToString(at)}`);
      }
    }
    for (let i = count; i < e.args.length; i++) this.checkExpr(e.args[i]);
    e.builtin = 'element';
    e.webProp = prop;
    return sig.ret === 'void' ? primType('void') : primType(sig.ret);
  }

  fetchResponseType(): Type {
    const fields: ObjectField[] = [
      { name: 'ok', type: primType('boolean') },
      { name: 'status', type: primType('number') },
      { name: 'text', type: primType('string') },
    ];
    const key = '{ok:boolean,status:number,text:string}';
    const info = this.internObject(key, fields);
    return { kind: 'object', fields: info.fields, objId: info.objId, name: info.name, key: info.key };
  }

  checkWebGlobalCall(e: Expr & { kind: 'call' }, name: string): Type {
    if (name === 'fetch') {
      const ret = (): Type => ({ kind: 'promise', elem: this.fetchResponseType() });
      if (e.args.length !== 1 && e.args.length !== 4) {
        this.error(e, `'fetch' expects 1 argument (url) or 4 arguments (url, method, contentType, body), got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        e.builtin = 'web';
        e.webProp = 'fetch';
        return ret();
      }
      const names = e.args.length === 1 ? ['url'] : ['url', 'method', 'contentType', 'body'];
      for (let i = 0; i < e.args.length; i++) {
        const at = this.checkExprWithExpected(e.args[i], primType('string'));
        if (at.kind !== 'string') {
          this.error(e.args[i], `argument ${i + 1} (${names[i]}) of 'fetch' must be string, got ${typeToString(at)}`);
        }
      }
      e.builtin = 'web';
      e.webProp = 'fetch';
      return ret();
    }
    if (name === 'setTimeout' || name === 'setInterval') {
      if (e.args.length !== 2) {
        this.error(e, `'${name}' expects 2 arguments (milliseconds, handler), got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return primType('number');
      }
      const ms = this.checkExprWithExpected(e.args[0], primType('number'));
      if (ms.kind !== 'number') this.error(e.args[0], `argument 1 of '${name}' must be number, got ${typeToString(ms)}`);
      const fn = this.resolveHandlerName(e.args[1], `'${name}' expects the name of a top-level function as its second argument (for example ${name}(1000, refresh))`);
      if (fn && this.checkEventHandler(fn, e.args[1], `timer handler '${fn.name}' must take no parameters and return void (or be async returning Promise<void>)`, false)) {
        e.handler = fn;
      }
      e.builtin = 'web';
      e.webProp = name;
      return primType('number');
    }
    if (name === 'onHashChange' || name === 'onPopState' || name === 'sseOpen' || name === 'wsOpen') {
      const isRouter = name === 'onHashChange' || name === 'onPopState';
      const handlerIdx = isRouter ? 0 : 1;
      const total = handlerIdx + 1;
      if (e.args.length !== total) {
        this.error(e, isRouter ? `'${name}' expects 1 argument (handler), got ${e.args.length}` : `'${name}' expects 2 arguments (url, handler), got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        e.builtin = 'web';
        e.webProp = name;
        return isRouter ? primType('void') : primType('number');
      }
      if (handlerIdx === 1) {
        const at = this.checkExprWithExpected(e.args[0], primType('string'));
        if (at.kind !== 'string') this.error(e.args[0], `argument 1 of '${name}' must be string (a URL), got ${typeToString(at)}`);
      }
      const fn = this.resolveHandlerName(e.args[handlerIdx], `'${name}' expects the name of a top-level function as its handler argument`);
      if (fn && this.checkEventHandler(fn, e.args[handlerIdx], `handler '${fn.name}' must take no parameters and return void (or take one Event parameter and/or return Promise<void>)`)) {
        e.handler = fn;
        e.withEvent = fn.params.length === 1;
      }
      e.builtin = 'web';
      e.webProp = name;
      return isRouter ? primType('void') : primType('number');
    }
    const spec = WEB_GLOBALS[name];
    if (!spec) throw new Error(`internal: unhandled web global ${name}`);
    if (e.args.length !== spec.args.length) {
      this.error(e, `'${name}' expects ${spec.args.length} argument${spec.args.length === 1 ? '' : 's'}, got ${e.args.length}`);
    }
    const count = Math.min(e.args.length, spec.args.length);
    for (let i = 0; i < count; i++) {
      const want = spec.args[i];
      const expected = this.domType(want);
      const at = this.checkExprWithExpected(e.args[i], expected);
      if (!this.domTypeMatches(at, want)) {
        this.error(e.args[i], `argument ${i + 1} of '${name}' must be ${typeToString(expected)}, got ${typeToString(at)}`);
      }
    }
    for (let i = count; i < e.args.length; i++) this.checkExpr(e.args[i]);
    e.builtin = 'web';
    e.webProp = name;
    return spec.ret === 'void' ? primType('void') : this.domType(spec.ret as DomArgKind | 'element[]');
  }

  checkJsonCall(e: Expr & { kind: 'call' }, prop: string): Type {
    if (prop === 'parse') {
      if (e.args.length !== 1) this.error(e, `'JSON.parse' expects 1 argument (JSON text), got ${e.args.length}`);
      for (let i = 0; i < e.args.length; i++) {
        const at = this.checkExprWithExpected(e.args[i], primType('string'));
        if (i === 0 && at.kind !== 'string') this.error(e.args[i], `argument 1 of 'JSON.parse' must be string, got ${typeToString(at)}`);
      }
      e.builtin = 'json';
      e.webProp = 'parse';
      return { kind: 'json' };
    }
    if (prop === 'stringify') {
      if (e.args.length !== 1) {
        this.error(e, `'JSON.stringify' expects 1 argument (a value), got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        e.builtin = 'json';
        e.webProp = 'stringify';
        return primType('string');
      }
      const t = this.checkExpr(e.args[0]);
      if (!this.isJsonSerializable(t)) {
        this.error(e.args[0], `JSON.stringify cannot serialize a value of type ${typeToString(t)} (only number, float, string, boolean, arrays, objects and Json)`);
      }
      e.builtin = 'json';
      e.webProp = 'stringify';
      return primType('string');
    }
    this.error(e.callee, `unknown JSON method 'JSON.${prop}' (available: parse, stringify)`);
    for (const a of e.args) this.checkExpr(a);
    return ERROR_TYPE;
  }

  isJsonSerializable(t: Type): boolean {
    switch (t.kind) {
      case 'number':
      case 'float':
      case 'string':
      case 'boolean':
      case 'json':
      case 'null':
        return true;
      case 'optional':
        return this.isJsonSerializable(t.elem);
      case 'array':
        return t.elem.kind === 'void' || this.isJsonSerializable(t.elem);
      case 'object':
        return t.fields.every((f) => this.isJsonSerializable(f.type));
      default:
        return false;
    }
  }

  /** Test-mode built-ins: test(name, handler), assert(cond, message), assertEq(actual, expected, message). */
  checkTestBuiltin(e: Expr & { kind: 'call' }, name: string): Type {
    if (!this.testMode) {
      this.error(e.callee, `'${name}' is only available in test mode (run with bloodscript test)`);
      for (const a of e.args) this.checkExpr(a);
      return primType('void');
    }
    const finish = (prop: string): Type => {
      e.builtin = 'test';
      e.webProp = prop;
      return primType('void');
    };
    if (name === 'test') {
      if (this.currentFn) this.error(e.callee, "'test' can only be used at the top level of a test file");
      if (e.args.length !== 2) {
        this.error(e, `'test' expects 2 arguments (name, handler), got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return finish('test');
      }
      const nameArg = e.args[0];
      const nt = this.checkExprWithExpected(nameArg, primType('string'));
      if (nt.kind !== 'string') this.error(nameArg, `argument 1 of 'test' must be string, got ${typeToString(nt)}`);
      const h = e.args[1];
      if (h.kind !== 'ident') {
        this.error(h, "test() expects the name of a top-level handler function with no parameters and no return value as its second argument");
        return finish('test');
      }
      const fn = this.fnMap.get(h.name);
      if (!fn) {
        this.error(h, `unknown test handler function '${h.name}'`);
      } else if (fn.params.length !== 0 || fn.returnType.kind !== 'void') {
        this.error(h, `test handler '${fn.name}' must take no parameters and return void (declare it as function ${fn.name}(): void)`);
      } else if (nameArg.kind === 'string') {
        if (nameArg.value.length === 0) this.error(nameArg, "'test' name cannot be empty");
        else {
          e.handler = fn;
          this.tests.push({ name: nameArg.value, handler: fn, pos: e });
        }
      }
      return finish('test');
    }
    if (name === 'assert') {
      if (e.args.length !== 2) {
        this.error(e, `'assert' expects 2 arguments (condition, message), got ${e.args.length}`);
        for (const a of e.args) this.checkExpr(a);
        return finish('assert');
      }
      const ct = this.checkExprWithExpected(e.args[0], primType('boolean'));
      if (ct.kind !== 'boolean') this.error(e.args[0], `argument 1 of 'assert' must be boolean, got ${typeToString(ct)}`);
      const mt = this.checkExprWithExpected(e.args[1], primType('string'));
      if (mt.kind !== 'string') this.error(e.args[1], `argument 2 of 'assert' must be string, got ${typeToString(mt)}`);
      return finish('assert');
    }
    // assertEq(actual, expected, message)
    if (e.args.length !== 3) {
      this.error(e, `'assertEq' expects 3 arguments (actual, expected, message), got ${e.args.length}`);
      for (const a of e.args) this.checkExpr(a);
      return finish('assertEq');
    }
    const t0 = this.checkExpr(e.args[0]);
    const okKind = ['number', 'float', 'string', 'boolean'].includes(t0.kind);
    if (!okKind) this.error(e.args[0], `argument 1 of 'assertEq' must be number, float, string or boolean, got ${typeToString(t0)}`);
    const t1 = this.checkExprWithExpected(e.args[1], okKind ? t0 : ERROR_TYPE);
    if (okKind && !sameType(t0, t1)) this.error(e.args[1], `argument 2 of 'assertEq' must be ${typeToString(t0)}, got ${typeToString(t1)}`);
    const mt = this.checkExprWithExpected(e.args[2], primType('string'));
    if (mt.kind !== 'string') this.error(e.args[2], `argument 3 of 'assertEq' must be string, got ${typeToString(mt)}`);
    return finish('assertEq');
  }

  checkCall(e: Expr & { kind: 'call' }): Type {
    const callee = e.callee;

    if (callee.kind === 'member') {
      const obj = callee.object;
      const prop = callee.property;

      if (obj.kind === 'ident' && obj.name === 'console' && !this.lookup('console')) {
        if (prop !== 'log') {
          this.error(callee, `'console.${prop}' is not supported in BloodScript v0.1 (only console.log)`);
          for (const a of e.args) this.checkExpr(a);
          return primType('void');
        }
        for (const a of e.args) {
          const t = this.checkExpr(a);
          if (!isPrintable(t)) {
            this.error(a, `console.log cannot print a value of type ${typeToString(t)} (only number, float, string, boolean in v0.1)`);
          }
        }
        e.builtin = 'console.log';
        if (this.currentFn) this.currentFn.directStdio = true;
        else this.topDirectStdio = true;
        return primType('void');
      }

      if (obj.kind === 'ident' && obj.name === 'console' && this.lookup('console')) {
        const cdecl = this.lookup('console')!;
        obj.decl = cdecl;
        obj.ty = cdecl.type;
        if (cdecl.type.kind !== 'object') {
          this.error(e, `console.${prop}(...) is not supported in BloodScript v0.1 (only console.log)`);
          for (const a of e.args) this.checkExpr(a);
          return primType('void');
        }
      }

      if (obj.kind === 'ident' && obj.name === 'dom' && !this.lookup('dom')) {
        return this.checkDomCall(e, prop);
      }

      if (obj.kind === 'ident' && obj.name === 'Math' && !this.lookup('Math')) {
        return this.checkMathCall(e, prop);
      }

      if (obj.kind === 'ident' && obj.name === 'JSON' && !this.lookup('JSON')) {
        return this.checkJsonCall(e, prop);
      }

      if (obj.kind === 'ident' && obj.name === 'req' && !this.lookup('req')) {
        return this.checkReqCall(e, prop);
      }

      if (obj.kind === 'ident' && obj.name === 'res' && !this.lookup('res')) {
        return this.checkResCall(e, prop);
      }

      if (obj.kind === 'ident' && obj.name === 'session' && !this.lookup('session')) {
        return this.checkSessionCall(e, prop);
      }

      const recv = this.checkExpr(obj);
      if (recv.kind === 'element') {
        return this.checkElementMethodCall(e, prop);
      }
      if (recv.kind === 'event') {
        if (prop === 'preventDefault' || prop === 'stopPropagation') {
          if (e.args.length !== 0) this.error(e, `'${prop}' expects 0 arguments, got ${e.args.length}`);
          for (const a of e.args) this.checkExpr(a);
          e.builtin = 'event';
          e.webProp = prop;
          return primType('void');
        }
        this.error(callee, `event has no method '${prop}' (available: preventDefault, stopPropagation)`);
        for (const a of e.args) this.checkExpr(a);
        return ERROR_TYPE;
      }
      if (recv.kind === 'promise') {
        this.error(callee, `Promise<${typeToString(recv.elem)}> has no method '${prop}' (use 'await' first)`);
        for (const a of e.args) this.checkExpr(a);
        return ERROR_TYPE;
      }
      if (recv.kind === 'map') return this.checkMapMethod(e, prop, recv, obj);
      if (recv.kind === 'set') return this.checkSetMethod(e, prop, obj);
      if (recv.kind === 'array' && prop === 'push') {
        if (e.args.length !== 1) {
          this.error(e, `'push' expects exactly 1 argument, got ${e.args.length}`);
          for (const a of e.args) this.checkExpr(a);
          return primType('void');
        }
        const at = this.checkExprWithExpected(e.args[0], recv.elem);
        if (recv.elem.kind !== 'void' && !this.assignableTo(recv.elem, at)) {
          this.error(e.args[0], `cannot push a value of type ${typeToString(at)} onto an array of ${typeToString(recv.elem)}`);
        }
        this.checkWritableReceiver(obj, 'push onto');
        e.builtin = 'array.push';
        return primType('void');
      }
      if (recv.kind === 'array' && prop === 'join') {
        if (e.args.length !== 1) {
          this.error(e, `'join' expects exactly 1 argument (a separator string), got ${e.args.length}`);
          for (const a of e.args) this.checkExpr(a);
          return ERROR_TYPE;
        }
        const at = this.checkExprWithExpected(e.args[0], primType('string'));
        if (at.kind !== 'string') this.error(e.args[0], `'join' separator must be string, got ${typeToString(at)}`);
        if (!['string', 'number', 'float', 'boolean'].includes(recv.elem.kind)) {
          this.error(callee, `'join' is only supported on arrays of number, float, string or boolean, got ${typeToString(recv)}`);
          return ERROR_TYPE;
        }
        e.builtin = 'array.join';
        e.webProp = 'join';
        return primType('string');
      }
      if (recv.kind === 'array') {
        const special = this.checkArrayMethod(e, prop, recv, obj);
        if (special) return special;
        this.error(callee, `arrays have no method '${prop}' (available: push, pop, shift, unshift, join, slice, concat, reverse, indexOf, includes, map, filter, forEach, reduce, some, every, find, findIndex, sort; properties: length, [i])`);
        for (const a of e.args) this.checkExpr(a);
        return ERROR_TYPE;
      }
      if (recv.kind === 'string') {
        return this.checkStringMethod(e, prop);
      }
      this.error(callee, `type ${typeToString(recv)} has no method '${prop}' in BloodScript v0.1`);
      for (const a of e.args) this.checkExpr(a);
      return ERROR_TYPE;
    }

    if (callee.kind === 'ident') {
      const fn = this.fnMap.get(callee.name) ?? this.importFns.get(callee.name);
      if (!fn) {
        const vd = this.lookup(callee.name);
        if (vd && vd.type.kind === 'function') {
          callee.decl = vd;
          const ft = vd.type;
          if (e.args.length !== ft.params.length) {
            this.error(e, `function value '${callee.name}' expects ${ft.params.length} argument${ft.params.length === 1 ? '' : 's'}, got ${e.args.length}`);
          }
          const cnt = Math.min(e.args.length, ft.params.length);
          for (let i = 0; i < cnt; i++) {
            const at = this.checkExprWithExpected(e.args[i], ft.params[i]);
            if (!this.assignableTo(ft.params[i], at)) {
              this.error(e.args[i], `argument ${i + 1} of '${callee.name}' must be ${typeToString(ft.params[i])}, got ${typeToString(at)}`);
            }
          }
          for (let i = cnt; i < e.args.length; i++) this.checkExpr(e.args[i]);
          return ft.ret;
        }
      }
      if (!fn) {
        if (callee.name === 'console') {
          this.error(callee, "'console' is not a function; did you mean console.log(...)?");
        } else if (this.lookup(callee.name)) {
          this.error(callee, `'${callee.name}' is not a function`);
        } else if (callee.name === 'main') {
          this.error(callee, "'main' is reserved and cannot be called");
        } else if (callee.name === 'parseInt' || callee.name === 'parseFloat') {
          const isInt = callee.name === 'parseInt';
          if (e.args.length !== 1) {
            this.error(e, `'${callee.name}' expects exactly 1 argument, got ${e.args.length}`);
          } else {
            const at = this.checkExprWithExpected(e.args[0], primType('string'));
            if (at.kind !== 'string') this.error(e.args[0], `'${callee.name}' expects a string, got ${typeToString(at)}`);
          }
          for (let i = 1; i < e.args.length; i++) this.checkExpr(e.args[i]);
          e.builtin = 'global';
          e.webProp = callee.name;
          return primType(isInt ? 'number' : 'float');
        } else if (callee.name === 'jsonString') {
          if (e.args.length !== 1) {
            this.error(e, `'jsonString' expects exactly 1 argument, got ${e.args.length}`);
          } else {
            const at = this.checkExprWithExpected(e.args[0], primType('string'));
            if (at.kind !== 'string') this.error(e.args[0], `'jsonString' expects a string, got ${typeToString(at)}`);
          }
          for (let i = 1; i < e.args.length; i++) this.checkExpr(e.args[i]);
          e.builtin = 'global';
          e.webProp = 'jsonString';
          return primType('string');
        } else if (callee.name === 'nowMs') {
          if (e.args.length !== 0) {
            this.error(e, `'nowMs' expects 0 arguments, got ${e.args.length}`);
            for (const a of e.args) this.checkExpr(a);
          }
          e.builtin = 'global';
          e.webProp = 'nowMs';
          return primType('number');
        } else if (callee.name === 'dateText') {
          if (e.args.length !== 1) {
            this.error(e, `'dateText' expects 1 argument (milliseconds since epoch), got ${e.args.length}`);
            for (const a of e.args) this.checkExpr(a);
          } else {
            const t = this.checkExprWithExpected(e.args[0], primType('number'));
            if (t.kind !== 'number') this.error(e.args[0], `argument 1 of 'dateText' must be number, got ${typeToString(t)}`);
          }
          for (let i = 1; i < e.args.length; i++) this.checkExpr(e.args[i]);
          e.builtin = 'global';
          e.webProp = 'dateText';
          return primType('string');
        } else if (JSON_ACCESSORS[callee.name]) {
          const spec = JSON_ACCESSORS[callee.name];
          if (e.args.length !== spec.args.length) {
            this.error(e, `'${callee.name}' expects ${spec.args.length} argument${spec.args.length === 1 ? '' : 's'}, got ${e.args.length}`);
          }
          const cnt = Math.min(e.args.length, spec.args.length);
          for (let i = 0; i < cnt; i++) {
            const want = spec.args[i];
            const expected = this.domType(want);
            const at = this.checkExprWithExpected(e.args[i], expected);
            if (!this.domTypeMatches(at, want)) {
              this.error(e.args[i], `argument ${i + 1} of '${callee.name}' must be ${typeToString(expected)}, got ${typeToString(at)}`);
            }
          }
          for (let i = cnt; i < e.args.length; i++) this.checkExpr(e.args[i]);
          e.builtin = 'json';
          e.webProp = callee.name;
          return this.domType(spec.ret as DomArgKind | 'element[]');
        } else if (WEB_GLOBALS[callee.name] || WEB_HANDLER_GLOBALS.includes(callee.name)) {
          if (!this.web) {
            this.error(callee, WEB_MODE_HINT(callee.name));
            for (const a of e.args) this.checkExpr(a);
            return ERROR_TYPE;
          }
          return this.checkWebGlobalCall(e, callee.name);
        } else if (callee.name === 'test' || callee.name === 'assert' || callee.name === 'assertEq') {
          return this.checkTestBuiltin(e, callee.name);
        } else if (SERVER_GLOBAL_NAMES.includes(callee.name)) {
          if (!this.server) {
            this.error(callee, SERVER_ONLY_HINT(callee.name));
            for (const a of e.args) this.checkExpr(a);
            return ERROR_TYPE;
          }
          return this.checkServerGlobalCall(e, callee.name);
        } else {
          this.error(callee, `unknown function '${callee.name}'`);
        }
        for (const a of e.args) this.checkExpr(a);
        return ERROR_TYPE;
      }
      if (e.args.length !== fn.params.length) {
        this.error(e, `function '${fnLabel(fn.name)}' expects ${fn.params.length} argument${fn.params.length === 1 ? '' : 's'}, got ${e.args.length}`);
      }
      const count = Math.min(e.args.length, fn.params.length);
      for (let i = 0; i < count; i++) {
        const p = fn.params[i];
        const at = this.checkExprWithExpected(e.args[i], p.type);
        if (!this.assignableTo(p.type, at)) {
          const hint = at.kind === 'promise' && p.type.kind !== 'promise' ? " (did you forget 'await'?)" : '';
          this.error(e.args[i], `argument ${i + 1} of '${fnLabel(fn.name)}' must be ${typeToString(p.type)}, got ${typeToString(at)}${hint}`);
        }
      }
      for (let i = count; i < e.args.length; i++) this.checkExpr(e.args[i]);
      e.fn = fn;
      if (this.currentFn) this.currentFn.calls.add(fn.name);
      else this.topCalls.add(fn.name);
      return fn.returnType;
    }

    this.checkExpr(callee);
    this.error(e, 'only named functions and the built-ins console.log / array.push can be called in BloodScript v0.1');
    for (const a of e.args) this.checkExpr(a);
    return ERROR_TYPE;
  }
}

function isNumeric(t: Type): boolean {
  return t.kind === 'number' || t.kind === 'float';
}

function isPrintable(t: Type): boolean {
  return t.kind === 'number' || t.kind === 'float' || t.kind === 'string' || t.kind === 'boolean';
}

export function sameType(a: Type, b: Type): boolean {
  return typeKey(a) === typeKey(b);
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
