// Phase 15 hardening tests: editor diagnostics (diagnoseFile), LSP server, REPL,
// deterministic parser/checker fuzzing, formatter whitespace-invariance property, and
// JSON parser/serializer fuzz parity on the Blood and JS backends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { compileAll, diagnoseFile } from '../src/compiler.ts';
import { CompileError } from '../src/diagnostics.ts';
import { formatSource, scanForFormatter } from '../src/formatter.ts';
import { lex } from '../src/lexer.ts';
import { parse } from '../src/parser.ts';
import { check } from '../src/checker.ts';
import { bloodSpawn } from '../src/toolchain.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.ts');

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-hardening-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(args: string[], cwd = ROOT, input?: string) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: process.env, input });
}

function norm(s: string): string {
  return s.replace(/\r\n/g, '\n');
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quoteBloodScript(s: string): string {
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t') + '"';
}

test('diagnoseFile: compile errors, lint warnings, imports and unsaved overlays', () => {
  withTempDir((dir) => {
    const lib = path.join(dir, 'lib.bs');
    const main = path.join(dir, 'main.bs');
    fs.writeFileSync(lib, 'function add(a: number, b: number): number { return a + b; }\n', 'utf8');
    fs.writeFileSync(
      main,
      'import { add } from "./lib.bs";\nfunction f(): number {\n    let unusedLocal = 1;\n    return add(1, "x");\n}\nconsole.log(f());\n',
      'utf8',
    );
    let diags = diagnoseFile(main);
    assert.ok(diags.some((d) => d.severity === 'error' && d.message.includes("argument 2 of 'add' must be number, got string")), JSON.stringify(diags));
    assert.ok(diags.some((d) => d.severity === 'warning' && d.code === 'unused-variable' && d.message.includes("unused variable 'unusedLocal'")), JSON.stringify(diags));

    // Unsaved overlay for the entry buffer fixes the error.
    const fixed = 'import { add } from "./lib.bs";\nconsole.log(add(1, 2));\n';
    diags = diagnoseFile(main, { overlay: (abs) => (path.resolve(abs) === path.resolve(main) ? fixed : undefined) });
    assert.deepEqual(diags, []);

    // Unsaved overlay for an imported module is used for export resolution.
    diags = diagnoseFile(main, {
      overlay: (abs) => {
        if (path.resolve(abs) === path.resolve(lib)) return 'function other(): void {}\n';
        if (path.resolve(abs) === path.resolve(main)) return fixed;
        return undefined;
      },
    });
    assert.ok(diags.some((d) => d.severity === 'error' && d.message.includes("has no export named 'add'")), JSON.stringify(diags));

    // Lint can be disabled.
    diags = diagnoseFile(main, { lint: false });
    assert.ok(diags.every((d) => d.severity === 'error'));

    // Missing files still return diagnostics instead of throwing.
    diags = diagnoseFile(path.join(dir, 'nope.bs'));
    assert.ok(diags.length > 0);
  });
});

test('diagnoseFile: web project entries, web APIs and // @web files are checked in web mode', () => {
  withTempDir((dir) => {
    // A web entry next to index.html is diagnosed like `bloodscript dev` / `web build` compiles it:
    // top-level state is visible in functions and a user function named render() is not the server builtin.
    const app = path.join(dir, 'app.bs');
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><script type="module" src="/app.js"></script>\n', 'utf8');
    fs.writeFileSync(
      app,
      [
        'let count = 0;',
        'function render(): void { dom.setText("count", `${count}`); }',
        'function bump(): void { count += 1; render(); }',
        'dom.on("inc", "click", bump);',
        'render();',
        '',
      ].join('\n'),
      'utf8',
    );
    assert.deepEqual(diagnoseFile(app), []);

    // Without index.html, web APIs or // @web this is a strict script, so the top-level-variable error is real.
    const plain = path.join(dir, 'plain');
    fs.mkdirSync(plain);
    const strict = path.join(plain, 'app.bs');
    const strictSrc = 'let count = 0;\nfunction show(): void { console.log(count); }\nshow();\n';
    fs.writeFileSync(strict, strictSrc, 'utf8');
    let diags = diagnoseFile(strict);
    assert.ok(diags.some((d) => d.severity === 'error' && d.message.includes("'count' is a top-level variable")), JSON.stringify(diags));

    // // @web opts an individual file (for example a shared web module) into web mode.
    fs.writeFileSync(strict, '// @web\n' + strictSrc, 'utf8');
    assert.deepEqual(diagnoseFile(strict), []);

    // Web-only APIs enable web mode even without index.html or the directive; real web-mode type errors still surface.
    fs.writeFileSync(
      strict,
      'let hits = 0;\nfunction tap(): void { hits += 1; dom.setText("n", hits); }\ndom.on("tap", "click", tap);\ntap();\n',
      'utf8',
    );
    diags = diagnoseFile(strict);
    assert.ok(diags.some((d) => d.severity === 'error' && d.message.includes("argument 2 of 'dom.setText' must be string, got number")), JSON.stringify(diags));
    assert.ok(!diags.some((d) => d.message.includes("'hits' is a top-level variable")), 'top-level state is valid in web mode');
  });
});

interface LspClient {
  child: ReturnType<typeof spawn>;
  messages: any[];
  send: (msg: any) => void;
  request: (id: number, method: string, params?: any) => Promise<any>;
  waitFor: (pred: (m: any) => boolean, timeoutMs?: number) => Promise<any>;
  stop: () => Promise<number | null>;
}

function startLsp(): LspClient {
  const child = spawn(process.execPath, [CLI, 'lsp'], { cwd: ROOT, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = Buffer.alloc(0);
  const messages: any[] = [];
  const waiters: (() => void)[] = [];
  child.stdout?.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const header = buffer.subarray(0, headerEnd).toString('ascii');
      const m = /content-length:\s*(\d+)/i.exec(header);
      if (!m) {
        buffer = buffer.subarray(headerEnd + 4);
        continue;
      }
      const len = Number(m[1]);
      if (buffer.length < headerEnd + 4 + len) return;
      const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + len).toString('utf8');
      buffer = buffer.subarray(headerEnd + 4 + len);
      try {
        messages.push(JSON.parse(body));
      } catch {
        // ignore malformed frame
      }
      for (const w of waiters.splice(0)) w();
    }
  });
  const send = (msg: any): void => {
    const body = Buffer.from(JSON.stringify(msg), 'utf8');
    child.stdin?.write(`Content-Length: ${body.length}\r\n\r\n`);
    child.stdin?.write(body);
  };
  const waitFor = (pred: (m: any) => boolean, timeoutMs = 8000): Promise<any> =>
    new Promise((resolve, reject) => {
      const existing = messages.find(pred);
      if (existing) {
        resolve(existing);
        return;
      }
      const timer = setTimeout(() => reject(new Error('LSP wait timed out; got: ' + JSON.stringify(messages.slice(-4)))), timeoutMs);
      const check = (): void => {
        const found = messages.find(pred);
        if (found) {
          clearTimeout(timer);
          resolve(found);
        } else {
          waiters.push(check);
        }
      };
      waiters.push(check);
    });
  const request = async (id: number, method: string, params?: any): Promise<any> => {
    send({ jsonrpc: '2.0', id, method, params });
    const msg = await waitFor((m) => m.id === id);
    return msg;
  };
  const stop = (): Promise<number | null> =>
    new Promise((resolve) => {
      if (child.exitCode !== null) {
        resolve(child.exitCode);
        return;
      }
      const timer = setTimeout(() => {
        child.kill();
        resolve(null);
      }, 4000);
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  return { child, messages, send, request, waitFor, stop };
}

test('LSP server: diagnostics, formatting, symbols, completion and shutdown over stdio', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-lsp-'));
  const lsp = startLsp();
  try {
    const file = path.join(dir, 'demo.bs');
    const uri = pathToFileURL(file).href;
    fs.writeFileSync(file, 'let x = 1;\nconsole.log(x);\n', 'utf8');

    const init = await lsp.request(1, 'initialize', { processId: process.pid, rootUri: null, capabilities: {} });
    assert.equal(init.result.serverInfo.name, 'bloodscript-lsp');
    assert.equal(init.result.capabilities.textDocumentSync, 1);
    assert.equal(init.result.capabilities.documentFormattingProvider, true);
    assert.equal(init.result.capabilities.documentSymbolProvider, true);
    assert.ok(init.result.capabilities.completionProvider);
    lsp.send({ jsonrpc: '2.0', method: 'initialized', params: {} });

    // Open a buffer with a type error and an unused local (lint warning).
    lsp.send({
      jsonrpc: '2.0',
      method: 'textDocument/didOpen',
      params: {
        textDocument: {
          uri,
          languageId: 'bloodscript',
          version: 1,
          text: 'function demo(flag: boolean): number {\n    let unused = 1;\n    let x: number = "bad";\n    return x;\n}\nconsole.log(demo(true));\n',
        },
      },
    });
    const diagMsg = await lsp.waitFor((m) => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri && m.params.diagnostics.length >= 2);
    const diags = diagMsg.params.diagnostics;
    assert.ok(diags.some((d: any) => d.severity === 1 && d.message.includes("type mismatch: 'x' is annotated as number")), JSON.stringify(diags));
    assert.ok(diags.some((d: any) => d.severity === 2 && d.code === 'unused-variable' && d.message.includes("unused variable 'unused'")), JSON.stringify(diags));

    // Fix via didChange (full sync): diagnostics become empty.
    const cleanUnformatted = 'function add(a:number,b:number):number{return a+b;}\nconsole.log(add(2,3));\n';
    lsp.send({
      jsonrpc: '2.0',
      method: 'textDocument/didChange',
      params: { textDocument: { uri, version: 2 }, contentChanges: [{ text: cleanUnformatted }] },
    });
    await lsp.waitFor((m) => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri && m.params.diagnostics.length === 0);

    // Formatting returns one full-document edit equal to formatSource.
    const fmt = await lsp.request(2, 'textDocument/formatting', { textDocument: { uri }, options: { tabSize: 4, insertSpaces: true } });
    assert.ok(Array.isArray(fmt.result) && fmt.result.length === 1);
    assert.equal(fmt.result[0].newText, formatSource(cleanUnformatted));
    assert.equal(fmt.result[0].range.start.line, 0);
    assert.equal(fmt.result[0].range.start.character, 0);

    // Document symbols.
    const syms = await lsp.request(3, 'textDocument/documentSymbol', { textDocument: { uri } });
    assert.deepEqual(
      syms.result.map((s: any) => [s.name, s.kind]),
      [['add', 12]],
    );

    // Completion includes keywords, types, built-ins and top-level user symbols.
    const comp = await lsp.request(4, 'textDocument/completion', { textDocument: { uri }, position: { line: 0, character: 0 } });
    const labels: string[] = comp.result.items.map((i: any) => i.label);
    for (const expected of ['function', 'const', 'switch', 'number', 'Map', 'JSON', 'assertEq', 'add']) {
      assert.ok(labels.includes(expected), `completion missing ${expected}`);
    }

    // Unknown request gets a method-not-found error.
    const unknown = await lsp.request(5, 'workspace/nope', {});
    assert.equal(unknown.error.code, -32601);

    // didClose clears diagnostics; documentSymbol/formatting on disk files still work after reopening.
    lsp.send({ jsonrpc: '2.0', method: 'textDocument/didClose', params: { textDocument: { uri } } });
    await lsp.waitFor((m) => m.method === 'textDocument/publishDiagnostics' && m.params.uri === uri && m.params.diagnostics.length === 0);

    const shutdown = await lsp.request(6, 'shutdown');
    assert.equal(shutdown.result, null);
    lsp.send({ jsonrpc: '2.0', method: 'exit' });
    const code = await lsp.stop();
    assert.equal(code, 0, 'LSP process must exit with code 0 after shutdown + exit');
  } finally {
    if (lsp.child.exitCode === null) lsp.child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('REPL: persistent declarations, functions, closures, errors and :reset', () => {
  const input = [
    'let x = 2',
    'x + 3',
    'function twice(n: number): number { return n * 2; }',
    'twice(x)',
    'let add = (a: number, b: number) => a + b;',
    'add(x, 5)',
    'x = 10',
    'x * 2',
    '"hi " + "there"',
    'JSON.stringify({ a: 1 })',
    'throw "boom"',
    '1 + 1',
    ':help',
    '1 +',
    ':nope',
    ':reset',
    'x',
    ':exit',
    '',
  ].join('\n');
  const res = runCli(['repl'], ROOT, input);
  assert.equal(res.status, 0, res.stderr);
  const lines = norm(res.stdout).split('\n');
  assert.deepEqual(lines.slice(0, 10), ['5', '4', '7', '20', 'hi there', '{"a":1}', 'runtime error: boom', '2', ':help            show this help', ':exit / :quit    leave the REPL']);
  assert.ok(lines.includes(':reset           forget all definitions and variables'));
  assert.ok(lines.some((l) => l.startsWith('error:')), 'expected a parse error line');
  assert.ok(lines.includes("unknown REPL command ':nope' (try :help)"));
  assert.ok(lines.includes("error: unknown identifier 'x'"), 'state must be cleared by :reset');
  assert.equal(res.stderr.trim(), '');
});

test('fuzz: parser/checker only throw CompileError on random token streams and truncated programs', () => {
  const rng = mulberry32(0xc0ffee);
  const pool = [
    'let', 'const', 'function', 'if', 'else', 'while', 'for', 'of', 'switch', 'case', 'default', 'do', 'try', 'catch', 'throw', 'return',
    'import', 'from', 'as', 'test', 'assert', 'assertEq', 'x', 'y', 'f', 'number', 'string', 'float', 'boolean', 'void', 'Json', 'Map', 'Set',
    'true', 'false', 'null', '0', '1', '42', '2.5', '"s"', "'q'", '`t`', '(', ')', '{', '}', '[', ']', ';', ',', '.', ':', '?', '??', '=>',
    '+', '-', '*', '/', '%', '=', '==', '!=', '<', '>', '<=', '>=', '&&', '||', '!', '++', '--', '+=', '<=', '&', '@', '\\',
  ];
  let checked = 0;
  for (let iter = 0; iter < 250; iter++) {
    const len = Math.floor(rng() * 22);
    const parts: string[] = [];
    for (let i = 0; i < len; i++) parts.push(pool[Math.floor(rng() * pool.length)]);
    const src = parts.join(' ');
    try {
      const program = parse(src);
      checked++;
      try {
        check(program);
      } catch (e) {
        assert.ok(e instanceof CompileError, `checker threw non-CompileError for ${JSON.stringify(src)}: ${String(e)}`);
      }
      // If it formats, formatting must be idempotent and preserve tokens for valid parses.
      try {
        const out = formatSource(src);
        assert.equal(formatSource(out), out, `formatter not idempotent for ${JSON.stringify(src)}`);
      } catch (e) {
        assert.ok(e instanceof CompileError, `formatter threw non-CompileError for ${JSON.stringify(src)}: ${String(e)}`);
      }
    } catch (e) {
      assert.ok(e instanceof CompileError, `parser threw non-CompileError for ${JSON.stringify(src)}: ${String(e)}`);
    }
  }
  assert.ok(checked > 10, `expected some random programs to parse, got ${checked}`);

  // Truncation fuzz: every prefix of a feature-rich program must parse or throw CompileError.
  const sample = `function classify(n: number): string {
  switch (n) { case 0: return "zero"; default: return "many"; }
}
function opt(x: number?): number { return x ?? 0; }
let xs: number?[] = [1, null];
let m: Map<string, number> = mapNew();
m.set("a", opt(null));
function run(flag: boolean): string {
  let out = "";
  do { out += "x"; } while (false);
  try { if (flag) { throw "boom"; } out += xs.map((v) => \`\${v ?? 0}\`).join(","); } catch (e) { out = e; }
  return out;
}
console.log(run(true), classify(0), m.keys().join(","));
`;
  for (let cut = 0; cut <= sample.length; cut++) {
    const src = sample.slice(0, cut);
    try {
      const program = parse(src);
      try {
        check(program);
      } catch (e) {
        assert.ok(e instanceof CompileError, `checker threw non-CompileError at cut ${cut}: ${String(e)}`);
      }
    } catch (e) {
      assert.ok(e instanceof CompileError, `parser threw non-CompileError at cut ${cut}: ${String(e)}`);
    }
  }
});

test('property: formatter is invariant under whitespace perturbations and idempotent', () => {
  const rng = mulberry32(0x5eed);
  const bases = [
    'function add(a: number, b: number): number { return a + b; }\nconsole.log(add(2, 3));\n',
    'let xs: number?[] = [1, null, 3];\nlet m: Map<string, number> = mapNew();\nm.set("a", 1);\nfor (let i = 0; i < 3; i++) { xs.unshift(i); }\n',
    'function pick(x: number?): number { if (x == null) { return 0; } else { return x > 2 ? x : 2; } }\ntry { throw "x"; } catch (e) { console.log(e); }\n',
    'let f = (a: number, b: number) => { let c = a + b; return c * 2; };\nconsole.log(f(1, 2));\n',
  ];
  const gaps = [' ', '  ', '\t', '\n', '\n   ', ' \n '];
  const sig = (src: string): string => lex(src).filter((t) => t.kind !== 'eof').map((t) => `${t.kind}:${t.value}`).join('|');
  for (const base of bases) {
    const canon = formatSource(base);
    assert.equal(formatSource(canon), canon);
    const tokens = scanForFormatter(canon);
    for (let trial = 0; trial < 12; trial++) {
      let perturbed = '';
      for (let i = 0; i < tokens.length; i++) {
        perturbed += tokens[i].raw;
        if (i + 1 < tokens.length) {
          const gap = gaps[Math.floor(rng() * gaps.length)];
          // ensure line comments never swallow the next token
          const nextIsSameLineComment = tokens[i].kind === 'lineComment';
          perturbed += nextIsSameLineComment && !gap.includes('\n') ? '\n' : gap;
        }
      }
      const out = formatSource(perturbed);
      assert.equal(out, canon, `formatter changed under whitespace perturbation (trial ${trial})`);
      assert.equal(formatSource(out), out);
      assert.equal(sig(perturbed), sig(out));
    }
  }
});

test('fuzz: JSON round-trip and malformed handling match on Blood and JS backends', () => {
  withTempDir((dir) => {
    const rng = mulberry32(0x1234567);
    const strChars = ['a', 'Z', ' ', '"', '\\', '\n', '\t', '\r', '\b', '\f', '\u0001', 'é', '血', '/'];
    const genString = (): string => {
      const len = Math.floor(rng() * 7);
      let s = '';
      for (let i = 0; i < len; i++) s += strChars[Math.floor(rng() * strChars.length)];
      return s;
    };
    const keyPool = ['a', 'b', 'z', 'k"q', 'é', 'key space', '\\slash'];
    const genValue = (depth: number): unknown => {
      const kind = depth >= 3 ? Math.floor(rng() * 5) : Math.floor(rng() * 7);
      switch (kind) {
        case 0:
          return null;
        case 1:
          return rng() < 0.5;
        case 2:
          return Math.floor(rng() * 201) - 100;
        case 3:
          return (Math.floor(rng() * 41) - 20) / 4; // quarter fractions, exact in binary
        case 4:
          return genString();
        case 5: {
          const n = Math.floor(rng() * 4);
          return Array.from({ length: n }, () => genValue(depth + 1));
        }
        default: {
          const n = Math.floor(rng() * 4);
          const obj: Record<string, unknown> = {};
          for (let i = 0; i < n; i++) obj[keyPool[Math.floor(rng() * keyPool.length)]] = genValue(depth + 1);
          return obj;
        }
      }
    };
    const canonicalize = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(canonicalize);
      if (v && typeof v === 'object') {
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(v as Record<string, unknown>).sort()) out[k] = canonicalize((v as Record<string, unknown>)[k]);
        return out;
      }
      return v;
    };
    const validTexts: string[] = [];
    const expectedLines: string[] = [];
    for (let i = 0; i < 30; i++) {
      const value = genValue(0);
      const text = JSON.stringify(value);
      validTexts.push(text);
      const parsed = JSON.parse(text);
      expectedLines.push(JSON.stringify(canonicalize(parsed)));
      expectedLines.push(String(parsed === null));
    }
    const invalidTexts = ['', '{', '[1,]', '{"a":}', '"unterminated', 'tru', 'falsee', '1.', '.5', '01', '--1', '1e', '"\\x"', '[1 2]', '{"a" 1}', 'null null', 'NaN', 'Infinity', '{"a":1,}', '   ', '{"a": 1, "b": }'];
    for (let i = 0; i < invalidTexts.length; i++) {
      expectedLines.push('null');
      expectedLines.push('true');
    }
    let program = '';
    validTexts.forEach((text, i) => {
      program += `let v${i} = JSON.parse(${quoteBloodScript(text)});\nconsole.log(JSON.stringify(v${i}));\nconsole.log(jsonIsNull(v${i}));\n`;
    });
    invalidTexts.forEach((text, i) => {
      program += `let b${i} = JSON.parse(${quoteBloodScript(text)});\nconsole.log(JSON.stringify(b${i}));\nconsole.log(jsonIsNull(b${i}));\n`;
    });
    const all = compileAll(program);
    fs.writeFileSync(path.join(dir, 'main.blood'), all.blood, 'utf8');
    fs.writeFileSync(path.join(dir, 'package.blood'), 'Package {\n    name: "bs_app"\n    src: "."\n    entry: "bs_script.main"\n}\n', 'utf8');
    const exe = path.join(dir, process.platform === 'win32' ? 'app.exe' : 'app');
    const build = bloodSpawn(['build', 'bs_script.main', '-o', exe], dir);
    assert.equal(build.status, 0, `blood build failed:\n${build.stdout}${build.stderr}`);
    const bloodRun = spawnSync(exe, [], { encoding: 'utf8' });
    assert.equal(bloodRun.status, 0, bloodRun.stderr);
    fs.writeFileSync(path.join(dir, 'app.mjs'), all.js, 'utf8');
    const jsRun = spawnSync(process.execPath, [path.join(dir, 'app.mjs')], { encoding: 'utf8' });
    assert.equal(jsRun.status, 0, jsRun.stderr);
    const expected = expectedLines.join('\n') + '\n';
    assert.equal(norm(jsRun.stdout), expected, 'JS JSON fuzz output');
    assert.equal(norm(bloodRun.stdout), expected, 'Blood JSON fuzz output must match JS');
  });
});

test('editor extension ships an LSP client wired to bloodscript lsp', () => {
  const base = path.join(ROOT, 'editors', 'vscode');
  const pkg = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
  assert.equal(pkg.main, './extension.js');
  assert.ok(pkg.activationEvents.includes('onLanguage:bloodscript'));
  assert.ok(pkg.contributes.configuration.properties['bloodscript.path']);
  const ext = fs.readFileSync(path.join(base, 'extension.js'), 'utf8');
  for (const marker of ["['lsp']", 'textDocument/publishDiagnostics', 'textDocument/formatting', 'textDocument/completion', 'textDocument/documentSymbol', 'createDiagnosticCollection']) {
    assert.ok(ext.includes(marker), `extension.js should contain ${marker}`);
  }
  const syntax = spawnSync(process.execPath, ['--check', path.join(base, 'extension.js')], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});
