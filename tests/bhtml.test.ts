// .bhtml pages: HTML with <?blood> ... <blood?> code islands, <?blood= ... <blood?> echoes,
// page("views/x.bhtml") in server programs, mapped diagnostics, LSP publishing and a native
// server end-to-end build.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  compileBhtmlPage,
  decodePageLine,
  encodePagePosition,
  pageFnName,
  remapPagePosition,
  resolvePagePath,
} from '../src/bhtml.ts';
import { compile, compileServerFile, compileWeb, diagnoseFile } from '../src/compiler.ts';
import { CompileError } from '../src/diagnostics.ts';
import { serverPackageManifest } from '../src/codegen_server.ts';
import { bloodSpawn, childEnv } from '../src/toolchain.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.ts');

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-bhtml-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function writeProject(dir: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function compileDiags(entry: string): { file?: string; line: number; col: number; message: string }[] {
  try {
    compileServerFile(entry);
    return [];
  } catch (e) {
    if (e instanceof CompileError) return e.diagnostics;
    throw e;
  }
}

const SERVER_STUB = ['function home(): void {', '    res.html(page("views/page.bhtml"));', '}', 'route("GET", "/", home);', 'listen(8080);', ''].join('\n');

// --------------------------------------------------------------------- unit

test('bhtml: tags compile to output writes, echoes use internal builtins, positions map back', () => {
  const src = [
    '<h1>Hi</h1>',
    '<?blood>',
    'let n: number = 2;',
    '<blood?>',
    '<p><?blood= n + 1 <blood?> / <?blood!= "<b>" + "x" + "</b>" <blood?></p>',
    'tail',
  ].join('\n');
  const page = compileBhtmlPage(src, 'test_page');
  assert.deepEqual(page.errors, []);
  assert.ok(page.source.startsWith('function test_page(): string {\nlet __bs_out = "";\n'));
  assert.ok(page.source.includes('__bs_out += "<h1>Hi</h1>\\n";'));
  assert.ok(page.source.includes('let n: number = 2;'));
  assert.ok(page.source.includes('__bs_out += __bs_bhtml_esc(n + 1);'));
  assert.ok(page.source.includes('__bs_out += __bs_bhtml_raw("<b>" + "x" + "</b>");'));
  assert.ok(page.source.includes('__bs_out += "tail";'));
  assert.ok(page.source.trimEnd().endsWith('return __bs_out;\n}'));

  // Line 5 has: <p><?blood= n + 1 <blood?> ... -> expression starts at column 13.
  const echoLine = page.lineMap.findIndex((e) => e.origLine === 5 && e.expr);
  assert.ok(echoLine >= 0);
  const genLine = echoLine + 1 + 2;
  const start = page.lineMap[echoLine].expr!.genStart;
  assert.deepEqual(remapPagePosition(page.lineMap, genLine, start), { line: 5, col: 13 });
  assert.deepEqual(remapPagePosition(page.lineMap, genLine, start + 4), { line: 5, col: 17 });
  // code line 3 maps 1:1; generated column 5 -> original column 5 ("let n...").
  const codeIdx = page.lineMap.findIndex((e) => e.origLine === 3 && !e.expr);
  assert.equal(remapPagePosition(page.lineMap, codeIdx + 3, 5).col, 5);

  // CRLF input keeps line numbers.
  const crlf = compileBhtmlPage('<p>a</p>\r\n<?blood> const x = 1; <blood?>\r\n<p>b</p>', 'crlf');
  assert.deepEqual(crlf.errors, []);
  assert.equal(crlf.source.split('\n')[3].trim(), 'const x = 1;');
  assert.equal(crlf.lineMap[crlf.lineMap.length - 1].origLine, 3);

  // Deterministic names, path resolution and virtual-line encoding.
  assert.equal(pageFnName('views/board.bhtml'), pageFnName('views/board.bhtml'));
  assert.notEqual(pageFnName('views/a-b.bhtml'), pageFnName('views/a_b.bhtml'));
  const resolved = resolvePagePath(path.resolve('C:/proj'), './views/part.bhtml');
  assert.equal(resolved.rel, 'views/part.bhtml');
  assert.equal(resolved.fnName, pageFnName('views/part.bhtml'));
  const enc = encodePagePosition({ line: 12, col: 4 }, 1);
  assert.deepEqual(decodePageLine(enc.line, 3), { pageIndex: 1, line: 12 });
  assert.equal(decodePageLine(50, 3), null);

  // Echo expressions containing both quote styles compile without template conflicts.
  const both = compileBhtmlPage('<p><?blood= `<b>${"x"}</b>` <blood?></p>', 'both');
  assert.deepEqual(both.errors, []);
  assert.ok(both.source.includes('__bs_out += __bs_bhtml_esc(`<b>${"x"}</b>`);'));
});

test('bhtml: scanner reports unclosed and empty tags with positions', () => {
  let p = compileBhtmlPage('<p>ok</p>\n<?blood>\nconst x = 1;\n', 'p1');
  assert.equal(p.errors.length, 1);
  assert.equal(p.errors[0].line, 2);
  assert.equal(p.errors[0].col, 1);
  assert.ok(p.errors[0].message.includes('unclosed <?blood> block'));

  p = compileBhtmlPage('<p>a</p>\n<span><?blood= x + 1\n', 'p2');
  assert.equal(p.errors.length, 1);
  assert.equal(p.errors[0].line, 2);
  assert.equal(p.errors[0].col, 7);
  assert.ok(p.errors[0].message.includes('unclosed <?blood= echo'));

  p = compileBhtmlPage('a\n  <?blood=   <blood?>\n', 'p3');
  assert.equal(p.errors.length, 1);
  assert.equal(p.errors[0].line, 2);
  assert.equal(p.errors[0].col, 3);
  assert.ok(p.errors[0].message.includes('empty'));

  p = compileBhtmlPage('<?blood!= <blood?>', 'p4');
  assert.equal(p.errors.length, 1);
  assert.ok(p.errors[0].message.includes('empty'));

  // A literal <blood?> outside a block is just HTML text; <?xml and plain <? are also text.
  p = compileBhtmlPage('<p>&lt;blood?&gt;</p>\n<?xml version="1.0"?>\n<? not blood ?>\n<blood?>', 'p5');
  assert.deepEqual(p.errors, []);
  assert.ok(p.source.includes('__bs_out += "<?xml version=\\"1.0\\"?>\\n";'));
  assert.ok(p.source.includes('__bs_out += "<? not blood ?>\\n";'));
});

// ------------------------------------------------------------ compile errors

test('bhtml: page errors map to .bhtml file/line/column; page() paths are validated', async () => {
  await withTempDir((dir) => {
    writeProject(dir, {
      'server.bloodscript': SERVER_STUB,
      'views/page.bhtml': '<!doctype html>\n<p>ok</p>\n<?blood>\nconst bad: number = "nope";\n<blood?>\n',
    });
    let diags = compileDiags(path.join(dir, 'server.bloodscript'));
    assert.equal(diags.length, 1);
    assert.equal(diags[0].file, 'views/page.bhtml');
    assert.equal(diags[0].line, 4);
    assert.ok(diags[0].message.includes("annotated as number but its initializer has type string"), diags[0].message);
    // The CLI formats page errors with the .bhtml path, not the entry file.
    const cli = spawnSync(process.execPath, [CLI, 'build', path.join(dir, 'server.bloodscript'), '--target', 'server', '-o', path.join(dir, 'x.exe')], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.notEqual(cli.status, 0);
    assert.match(cli.stderr, /views[\\/]page\.bhtml:4:\d+: error: type mismatch/, cli.stderr);

    // Echo type errors point at the expression inside the echo.
    writeProject(dir, { 'views/page.bhtml': '<p>a</p>\n<?blood> let xs: string[] = ["a"]; <blood?>\n<p><?blood= xs <blood?></p>\n' });
    diags = compileDiags(path.join(dir, 'server.bloodscript'));
    assert.equal(diags.length, 1);
    assert.equal(diags[0].file, 'views/page.bhtml');
    assert.equal(diags[0].line, 3);
    assert.equal(diags[0].col, 13);
    assert.ok(diags[0].message.includes('<?blood= ... <blood?> cannot output a value of type string[]'), diags[0].message);

    // Syntax errors inside code blocks map back too.
    writeProject(dir, { 'views/page.bhtml': '<p>a</p>\n<?blood> const x = ; <blood?>\n' });
    diags = compileDiags(path.join(dir, 'server.bloodscript'));
    assert.equal(diags[0].file, 'views/page.bhtml');
    assert.equal(diags[0].line, 2);
    assert.ok(diags[0].message.includes("unexpected ';'"), diags[0].message);

    // Unclosed tags are reported by the preprocessor with the .bhtml path.
    writeProject(dir, { 'views/page.bhtml': '<p>a</p>\n<?blood>\nconst x = 1;\n' });
    diags = compileDiags(path.join(dir, 'server.bloodscript'));
    assert.equal(diags[0].file, 'views/page.bhtml');
    assert.equal(diags[0].line, 2);
    assert.ok(okMsg(diags[0].message, 'unclosed <?blood> block'), diags[0].message);

    // Missing page: error on the page() call in the calling file.
    writeProject(dir, { 'server.bloodscript': 'function home(): void {\n    res.html(page("views/nope.bhtml"));\n}\nroute("GET", "/", home);\nlisten(8080);\n' });
    diags = compileDiags(path.join(dir, 'server.bloodscript'));
    assert.equal(diags.length, 1);
    assert.equal(diags[0].file, undefined);
    assert.equal(diags[0].line, 2);
    assert.ok(diags[0].message.includes("page file not found: 'views/nope.bhtml'"), diags[0].message);

    // Non-bhtml path, non-literal path, wrong arity and top-level use.
    writeProject(dir, { 'server.bloodscript': 'function home(): void {\n    res.html(page("views/board.html"));\n}\nroute("GET", "/", home);\nlisten(8080);\n' });
    diags = compileDiags(path.join(dir, 'server.bloodscript'));
    assert.ok(diags.some((d) => d.message.includes('page() path must end with .bhtml')), JSON.stringify(diags));
    writeProject(dir, { 'server.bloodscript': 'const p = "views/page.bhtml";\nfunction home(): void {\n    res.html(page(p));\n}\nroute("GET", "/", home);\nlisten(8080);\n', 'views/page.bhtml': '<p>x</p>' });
    diags = compileDiags(path.join(dir, 'server.bloodscript'));
    assert.ok(diags.some((d) => d.message.includes('page() path must be a string literal')), JSON.stringify(diags));
    writeProject(dir, { 'server.bloodscript': 'function home(): void {\n    res.html(page("views/page.bhtml", "extra"));\n}\nroute("GET", "/", home);\nlisten(8080);\n', 'views/page.bhtml': '<p>x</p>' });
    diags = compileDiags(path.join(dir, 'server.bloodscript'));
    assert.ok(diags.some((d) => d.message.includes("'page' expects 1 argument")), JSON.stringify(diags));
    writeProject(dir, { 'server.bloodscript': 'const x = page("views/page.bhtml");\nfunction home(): void { res.text("x"); }\nroute("GET", "/", home);\nlisten(8080);\n', 'views/page.bhtml': '<p>x</p>' });
    diags = compileDiags(path.join(dir, 'server.bloodscript'));
    assert.ok(diags.some((d) => d.message.includes("'page' can only be used inside a function")), JSON.stringify(diags));

    // page() is server-only.
    assert.throws(() => compile('function f(): string { return page("views/page.bhtml"); }'), (e: unknown) => e instanceof CompileError && e.message.includes("'page' is a server-mode built-in"));
    assert.throws(() => compileWeb('function f(): string { return page("views/page.bhtml"); }'), (e: unknown) => e instanceof CompileError && e.message.includes("'page' is a server-mode built-in"));
  });
});

function okMsg(message: string, fragment: string): boolean {
  return message.includes(fragment);
}

// ---------------------------------------------------- partials, scope, cycles

test('bhtml: pages use server globals/functions, partials work and cycles are rejected', async () => {
  await withTempDir((dir) => {
    writeProject(dir, {
      'server.bloodscript': [
        'const site = "Demo";',
        'function shout(text: string): string { return text.toUpperCase(); }',
        'function home(): void { res.html(page("views/home.bhtml")); }',
        'route("GET", "/", home);',
        'listen(8080);',
        '',
      ].join('\n'),
      'views/home.bhtml': '<h1><?blood= shout(site) <blood?></h1>\n<div><?blood!= page("views/part.bhtml") <blood?></div>\n',
      'views/part.bhtml': '<em><?blood= site <blood?></em>',
    });
    const out = compileServerFile(path.join(dir, 'server.bloodscript'));
    assert.ok(out.blood.includes('fn___bs_page_views_home_'));
    assert.ok(out.blood.includes('fn___bs_page_views_part_'));
    assert.ok(out.blood.includes('bsw_html_escape'));
    // Both pages are emitted once.
    assert.equal(out.blood.split('priv fn fn___bs_page_views_part_').length, 2);
    assert.equal(out.blood.split('priv fn fn___bs_page_views_home_').length, 2);

    // Cycle: page A includes itself -> diagnostic on A at the page() call.
    writeProject(dir, { 'views/home.bhtml': '<p>a</p>\n<?blood!= page("views/home.bhtml") <blood?>\n' });
    let diags = compileDiags(path.join(dir, 'server.bloodscript'));
    assert.equal(diags.length, 1);
    assert.equal(diags[0].file, 'views/home.bhtml');
    assert.equal(diags[0].line, 2);
    assert.ok(diags[0].message.includes("page() cycle: 'views/home.bhtml'"), diags[0].message);

    // Mutual cycle: A -> B -> A, reported at B's page() call.
    writeProject(dir, {
      'views/home.bhtml': '<div><?blood!= page("views/part.bhtml") <blood?></div>',
      'views/part.bhtml': 'x\n<?blood!= page("views/home.bhtml") <blood?>',
    });
    diags = compileDiags(path.join(dir, 'server.bloodscript'));
    assert.ok(diags.some((d) => d.file === 'views/part.bhtml' && d.line === 2 && d.message.includes('page() cycle')), JSON.stringify(diags));

    // Missing partial is reported on the calling page.
    writeProject(dir, { 'views/home.bhtml': 'x\n<?blood!= page("views/missing.bhtml") <blood?>\n' });
    diags = compileDiags(path.join(dir, 'server.bloodscript'));
    assert.equal(diags[0].file, 'views/home.bhtml');
    assert.equal(diags[0].line, 2);
    assert.ok(diags[0].message.includes("page file not found: 'views/missing.bhtml'"), diags[0].message);

    // Functions cannot be declared inside pages (they would be nested functions).
    writeProject(dir, { 'views/home.bhtml': '<?blood>\nfunction nested(): void {}\n<blood?>\n' });
    diags = compileDiags(path.join(dir, 'server.bloodscript'));
    assert.ok(diags.some((d) => d.file === 'views/home.bhtml' && d.message.includes('nested functions are not supported')), JSON.stringify(diags));
  });
});

// ------------------------------------------------------------- diagnoseFile

test('bhtml: diagnoseFile checks .bhtml pages and server scripts in server mode', async () => {
  await withTempDir((dir) => {
    writeProject(dir, {
      'server.bloodscript': [
        'const site = "Demo";',
        'dbOpen("data.db");',
        'dbScript("CREATE TABLE IF NOT EXISTS tasks(id INTEGER PRIMARY KEY, text TEXT, done INTEGER)");',
        'function home(): void { res.html(page("views/page.bhtml")); }',
        'route("GET", "/", home);',
        'static("/assets", "public");',
        'listen(8080);',
        '',
      ].join('\n'),
      'views/page.bhtml': [
        '<?blood>',
        'const filter = req.query("filter");',
        'const token = csrfToken();',
        'const rows = dbQuery("SELECT id, text FROM tasks WHERE done = ?", ["0"], { id: 0, text: "" });',
        '<blood?>',
        '<h1><?blood= site <blood?></h1>',
        '<p><?blood= filter <blood?> <?blood= token <blood?> <?blood= rows.length <blood?></p>',
        '<div><?blood!= page("views/part.bhtml") <blood?></div>',
        '',
      ].join('\n'),
      'views/part.bhtml': '<span><?blood= site <blood?></span>',
    });
    const server = path.join(dir, 'server.bloodscript');
    const page = path.join(dir, 'views', 'page.bhtml');
    assert.deepEqual(diagnoseFile(server), [], 'server.bloodscript with server builtins should have no strict-mode errors');
    assert.deepEqual(diagnoseFile(page), [], 'valid .bhtml page should be clean');
    assert.deepEqual(diagnoseFile(path.join(dir, 'views', 'part.bhtml')), [], 'partial page should be clean (uses server global)');

    // Break the page: both the page itself and the server file report an error at the .bhtml position.
    const broken = '<p>ok</p>\n<?blood>\nconst bad: number = "text";\n<blood?>\n';
    writeProject(dir, { 'views/page.bhtml': broken });
    let pd = diagnoseFile(page);
    assert.equal(pd.length, 1);
    assert.equal(pd[0].line, 3);
    assert.ok(pd[0].message.includes('type mismatch'), pd[0].message);
    assert.equal(pd[0].file, undefined);
    let sd = diagnoseFile(server);
    const pageErr = sd.find((d) => d.severity === 'error');
    assert.ok(pageErr, JSON.stringify(sd));
    assert.equal(pageErr.file, path.resolve(page));
    assert.equal(pageErr.line, 3);

    // Unsaved overlay for the page is used by both the page and the server diagnostics.
    const fixed = '<?blood>\nconst ok: number = 1;\n<blood?>\n<p><?blood= ok + 1 <blood?></p>\n';
    const overlay = (abs: string): string | undefined => (path.resolve(abs) === path.resolve(page) ? fixed : undefined);
    assert.deepEqual(diagnoseFile(page, { overlay }), []);
    assert.deepEqual(diagnoseFile(server, { overlay }), []);

    // Echo type error in an overlay maps to the page.
    const badEcho = '<p>\n<?blood= [1, 2] <blood?></p>\n';
    const echoOverlay = (abs: string): string | undefined => (path.resolve(abs) === path.resolve(page) ? badEcho : undefined);
    pd = diagnoseFile(page, { overlay: echoOverlay });
    assert.equal(pd.length, 1);
    assert.equal(pd[0].line, 2);
    assert.ok(pd[0].message.includes('<?blood= ... <blood?> cannot output a value of type number[]'), pd[0].message);
  });

  // Standalone page without a server file still checks with server builtins (synthetic dbOpen).
  await withTempDir((dir) => {
    const page = path.join(dir, 'solo.bhtml');
    fs.writeFileSync(page, '<p><?blood= req.query("q") <blood?> <?blood= session.get("user") <blood?> <?blood= dbQuery("SELECT 1 AS n", [], { n: 0 }).length <blood?></p>\n', 'utf8');
    assert.deepEqual(diagnoseFile(page), []);
    fs.writeFileSync(page, '<p><?blood= missingName <blood?></p>\n', 'utf8');
    const d = diagnoseFile(page);
    assert.equal(d.length, 1);
    assert.equal(d[0].line, 1);
    assert.ok(d[0].message.includes("unknown identifier 'missingName'"), d[0].message);

    // Strict scripts still use strict checking (top-level vars are not visible in functions).
    const strict = path.join(dir, 'strict.bs');
    fs.writeFileSync(strict, 'const top = 1;\nfunction f(): number { return top; }\nconsole.log(f());\n', 'utf8');
    assert.ok(diagnoseFile(strict).some((x) => x.message.includes("'top' is a top-level variable")));
  });
});

// ---------------------------------------------------------------- LSP over stdio

interface LspClient {
  child: ChildProcess;
  messages: any[];
  send: (msg: any) => void;
  request: (id: number, method: string, params?: any) => Promise<any>;
  waitFor: (pred: (m: any) => boolean, timeoutMs?: number, fromIndex?: number) => Promise<any>;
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
  const waitFor = (pred: (m: any) => boolean, timeoutMs = 8000, fromIndex = 0): Promise<any> =>
    new Promise((resolve, reject) => {
      const existing = messages.slice(fromIndex).find(pred);
      if (existing) {
        resolve(existing);
        return;
      }
      const timer = setTimeout(() => reject(new Error('LSP wait timed out; got: ' + JSON.stringify(messages.slice(-4)))), timeoutMs);
      const check = (): void => {
        const found = messages.slice(fromIndex).find(pred);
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
    return waitFor((m) => m.id === id);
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

test('LSP: server scripts and .bhtml pages report server-mode diagnostics, page errors publish at the page URI', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-bhtml-lsp-'));
  const lsp = startLsp();
  try {
    const server = path.join(dir, 'server.bloodscript');
    const page = path.join(dir, 'views', 'page.bhtml');
    writeProject(dir, {
      'server.bloodscript': 'const site = "Demo";\nfunction home(): void { res.html(page("views/page.bhtml")); }\nroute("GET", "/", home);\nlisten(8080);\n',
      'views/page.bhtml': '<h1><?blood= site <blood?></h1>\n<p><?blood= req.query("q") <blood?></p>\n',
    });
    const serverUri = pathToFileURL(server).href;
    const pageUri = pathToFileURL(page).href;
    await lsp.request(1, 'initialize', { processId: process.pid, rootUri: null, capabilities: {} });
    lsp.send({ jsonrpc: '2.0', method: 'initialized', params: {} });

    // Opening a valid server script must NOT produce the old strict-mode false errors.
    let mark = lsp.messages.length;
    lsp.send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri: serverUri, languageId: 'bloodscript', version: 1, text: fs.readFileSync(server, 'utf8') } } });
    let pub = await lsp.waitFor((m) => m.method === 'textDocument/publishDiagnostics' && m.params?.uri === serverUri, 8000, mark);
    assert.deepEqual(pub.params.diagnostics, [], JSON.stringify(pub.params.diagnostics));

    // Opening a valid .bhtml page gives no diagnostics.
    mark = lsp.messages.length;
    lsp.send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri: pageUri, languageId: 'bhtml', version: 1, text: fs.readFileSync(page, 'utf8') } } });
    pub = await lsp.waitFor((m) => m.method === 'textDocument/publishDiagnostics' && m.params?.uri === pageUri, 8000, mark);
    assert.deepEqual(pub.params.diagnostics, []);

    // Unsaved edit introduces an error in the page -> diagnostics at the page URI with mapped range.
    mark = lsp.messages.length;
    lsp.send({ jsonrpc: '2.0', method: 'textDocument/didChange', params: { textDocument: { uri: pageUri, version: 2 }, contentChanges: [{ text: '<h1><?blood= site <blood?></h1>\n<p>\n<?blood= [1, 2] <blood?></p>\n' }] } });
    pub = await lsp.waitFor((m) => m.method === 'textDocument/publishDiagnostics' && m.params?.uri === pageUri && m.params.diagnostics.length > 0, 8000, mark);
    assert.equal(pub.params.diagnostics.length, 1);
    assert.equal(pub.params.diagnostics[0].range.start.line, 2); // 0-based line 3 of the .bhtml
    assert.ok(pub.params.diagnostics[0].message.includes('cannot output a value of type number[]'), pub.params.diagnostics[0].message);

    // Fixing the page clears its diagnostics.
    mark = lsp.messages.length;
    lsp.send({ jsonrpc: '2.0', method: 'textDocument/didChange', params: { textDocument: { uri: pageUri, version: 3 }, contentChanges: [{ text: '<h1><?blood= site <blood?></h1>\n<p><?blood= 1 + 1 <blood?></p>\n' }] } });
    pub = await lsp.waitFor((m) => m.method === 'textDocument/publishDiagnostics' && m.params?.uri === pageUri, 8000, mark);
    assert.deepEqual(pub.params.diagnostics, []);

    // Close the page, then make the on-disk page broken and open a server tab:
    // server diagnostics for the broken page are published under the page URI.
    lsp.send({ jsonrpc: '2.0', method: 'textDocument/didClose', params: { textDocument: { uri: pageUri } } });
    fs.writeFileSync(page, '<h2>broken</h2>\n<?blood>\nlet x: number = "bad";\n<blood?>\n', 'utf8');
    mark = lsp.messages.length;
    lsp.send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri: serverUri, languageId: 'bloodscript', version: 2, text: fs.readFileSync(server, 'utf8') } } });
    pub = await lsp.waitFor((m) => m.method === 'textDocument/publishDiagnostics' && m.params?.uri === pageUri && m.params.diagnostics.length > 0, 8000, mark);
    assert.equal(pub.params.diagnostics.length, 1);
    assert.equal(pub.params.diagnostics[0].range.start.line, 2);
    assert.ok(pub.params.diagnostics[0].message.includes('type mismatch'), pub.params.diagnostics[0].message);
    const serverPub = lsp.messages
      .slice(mark)
      .filter((m) => m.method === 'textDocument/publishDiagnostics' && m.params?.uri === serverUri)
      .pop();
    assert.deepEqual(serverPub.params.diagnostics, [], 'server.bloodscript itself has no errors');

    const shutdown = await lsp.request(99, 'shutdown');
    assert.equal(shutdown.result, null);
    lsp.send({ jsonrpc: '2.0', method: 'exit' });
    assert.equal(await lsp.stop(), 0);
  } finally {
    await lsp.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------ native server end-to-end

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

async function startPagesServer(entry: string): Promise<{ base: string; stop: () => Promise<void> }> {
  const compiled = compileServerFile(entry);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-bhtml-build-'));
  const exe = path.join(dir, process.platform === 'win32' ? 'srv.exe' : 'srv');
  fs.writeFileSync(path.join(dir, 'package.blood'), serverPackageManifest(compiled.usesDb), 'utf8');
  fs.writeFileSync(path.join(dir, 'main.blood'), compiled.blood, 'utf8');
  if (compiled.usesDb) {
    let lock = bloodSpawn(['pkg', 'lock'], dir);
    if (lock.status !== 0) lock = bloodSpawn(['pkg', 'lock', '--offline'], dir);
    if (lock.status !== 0) throw new Error(`blood pkg lock failed:\n${lock.stdout}${lock.stderr}`);
  }
  const build = bloodSpawn(['build', 'bs_script.main', '-o', exe], dir);
  if (build.status !== 0) throw new Error(`blood build failed:\n${build.stdout}${build.stderr}`);
  const port = await freePort();
  const child = spawn(exe, [], { cwd: dir, env: { ...childEnv(), PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) break;
    try {
      await fetch(base + '/__probe__');
      ready = true;
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  if (!ready) {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error('bhtml test server did not start');
  }
  return {
    base,
    stop: async () => {
      child.kill();
      await new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 2000);
        child.once('exit', () => {
          clearTimeout(t);
          resolve();
        });
      });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('bhtml end-to-end: native server renders pages with escaping, raw echo, loops, partials and server functions', async () => {
  await withTempDir(async (dir) => {
    writeProject(dir, {
      'server.bloodscript': [
        'const title = "BHTML <Test>";',
        'function label(): string { return "from server fn"; }',
        'function home(): void { res.html(page("views/home.bhtml")); }',
        'function greet(): void { res.html(page("views/greet.bhtml")); }',
        'route("GET", "/", home);',
        'route("GET", "/greet/{name}", greet);',
        'listen(8080);',
        '',
      ].join('\n'),
      'views/home.bhtml': [
        '<h1><?blood= title <blood?></h1>',
        '<?blood> let items: string[] = ["<b>", "c&d", "it\'s"]; <blood?>',
        '<ul><?blood> for (const item of items) { <blood?><li><?blood= item <blood?></li><?blood> } <blood?></ul>',
        '<p><?blood!= "<i>" + label() + "</i>" <blood?></p>',
        '<div><?blood!= page("views/part.bhtml") <blood?></div>',
        '<?blood> const n = items.length; <blood?><span><?blood= n * 2 <blood?></span>',
        '<?blood> if (n == 3 && title.length > 5) { <blood?><b class="ok">yes</b><?blood> } else { <blood?><b>no</b><?blood> } <blood?>',
        '',
      ].join('\n'),
      'views/part.bhtml': '<em>partial: <?blood= title <blood?> / <?blood= 2.5 <blood?></em>',
      'views/greet.bhtml': '<p>Hello, <?blood= req.param("name") <blood?>!</p>',
    });
    const server = await startPagesServer(path.join(dir, 'server.bloodscript'));
    try {
      const res = await fetch(server.base + '/');
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /text\/html/);
      const body = await res.text();
      assert.ok(body.includes('<h1>BHTML &lt;Test&gt;</h1>'), body);
      assert.ok(body.includes('<li>&lt;b&gt;</li>') && body.includes('<li>c&amp;d</li>') && body.includes('<li>it&#39;s</li>'), body);
      assert.ok(body.includes('<p><i>from server fn</i></p>'), body);
      assert.ok(body.includes('<div><em>partial: BHTML &lt;Test&gt; / 2.5</em></div>'), body);
      assert.ok(body.includes('<span>6</span>'), body);
      assert.ok(body.includes('<b class="ok">yes</b>') && !body.includes('<b>no</b>'), body);
      assert.ok(!body.includes('<script'), 'no JavaScript should be emitted');

      const greetRes = await fetch(server.base + '/greet/%3Cx%3E%20%26%20y');
      assert.equal(greetRes.status, 200);
      assert.equal((await greetRes.text()).trim(), '<p>Hello, &lt;x&gt; &amp; y!</p>');

      const missing = await fetch(server.base + '/nope');
      assert.equal(missing.status, 404);
    } finally {
      await server.stop();
    }
  });
});
