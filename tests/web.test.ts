// Web layer tests: web-mode compilation, dom.* codegen, static site build, dev server.
// No browser or Blood toolchain required.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileAll, compileWeb, compileWebProject, compileWebWasm } from '../src/compiler.ts';
import { CompileError } from '../src/diagnostics.ts';
import { buildWeb, transformHtml } from '../src/webbuild.ts';
import { startDevServer } from '../src/devserver.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.ts');
const COUNTER = path.join(ROOT, 'examples', 'web', 'counter');

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-web-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function webErrorsOf(src: string): string[] {
  try {
    compileWeb(src, { alwaysRunMain: true });
    return [];
  } catch (e) {
    if (e instanceof CompileError) return e.diagnostics.map((d) => `${d.line}:${d.col}: ${d.message}`);
    throw e;
  }
}

function hasWebError(src: string, fragment: string): void {
  const es = webErrorsOf(src);
  assert.ok(es.some((e) => e.includes(fragment)), `expected error containing ${JSON.stringify(fragment)}, got:\n${es.join('\n') || '(none)'}`);
}

function rawGet(port: number, rawPath: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

// ---------------------------------------------------------------- web mode compile

test('web mode: top-level variables become globals visible in functions', () => {
  const out = compileWeb(
    `
    let count = 0;
    const step = 2;
    function bump(): void { count += step; }
    dom.on("btn", "click", bump);
    bump();
  `,
    { alwaysRunMain: true },
  ).js;
  assert.match(out, /^let v1_count;$/m);
  assert.match(out, /^let v2_step;$/m);
  assert.match(out, /function fn_bump\(\) \{\n  v1_count \+= v2_step;\n\}/);
  assert.match(out, /__bs_el\("btn"\)\.addEventListener\("click", fn_bump\)/);
  // globals are initialized inside main in source order, then main runs unconditionally
  assert.match(out, /function __bs_main\(\) \{\n  v1_count = 0;\n  v2_step = 2;\n  __bs_el\("btn"\)\.addEventListener/);
  assert.match(out, /__bs_main\(\);\n$/);
  assert.doesNotMatch(out, /pathToFileURL/);
});

test('strict (Blood) mode rejects web programs with a helpful hint', () => {
  try {
    compileAll('dom.setText("x", "y");');
    assert.fail('expected a CompileError');
  } catch (e) {
    assert.ok(e instanceof CompileError);
    assert.match(e.diagnostics[0].message, /'dom' is a web API and is only available when compiling for the web/);
  }
  // top-level variables are still not visible inside functions in strict mode
  try {
    compileAll('let g = 1;\nfunction f(): number { return g; }');
    assert.fail('expected a CompileError');
  } catch (e) {
    assert.ok(e instanceof CompileError);
    assert.match(e.diagnostics[0].message, /top-level variable and is not visible inside functions/);
  }
});

test('dom.* calls compile to DOM operations', () => {
  const out = compileWeb(
    `
    function go(): void { }
    dom.setText("out", "hi");
    const t = dom.getText("out");
    dom.setHtml("out", "<b>x</b>");
    dom.setValue("name", "Ada");
    const v = dom.getValue("name");
    dom.setChecked("ok", true);
    const c = dom.isChecked("ok");
    dom.addClass("out", "a");
    dom.removeClass("out", "b");
    const tg = dom.toggleClass("out", "c");
    const hc = dom.hasClass("out", "a");
    dom.setStyle("out", "color", "red");
    dom.hide("out");
    dom.show("out");
    dom.setAttr("out", "data-x", "1");
    const at = dom.getAttr("out", "data-x");
    dom.on("out", "click", go);
  `,
    { alwaysRunMain: true },
  ).js;
  assert.match(out, /\(__bs_el\("out"\)\.textContent = "hi"\)/);
  assert.match(out, /\(__bs_el\("out"\)\.textContent \?\? ""\)/);
  assert.match(out, /\(__bs_el\("out"\)\.innerHTML = "<b>x<\/b>"\)/);
  assert.match(out, /\(__bs_el\("name"\)\.value = "Ada"\)/);
  assert.match(out, /String\(__bs_el\("name"\)\.value \?\? ""\)/);
  assert.match(out, /\(__bs_el\("ok"\)\.checked = true\)/);
  assert.match(out, /Boolean\(__bs_el\("ok"\)\.checked\)/);
  assert.match(out, /__bs_el\("out"\)\.classList\.add\("a"\)/);
  assert.match(out, /__bs_el\("out"\)\.classList\.remove\("b"\)/);
  assert.match(out, /__bs_el\("out"\)\.classList\.toggle\("c"\)/);
  assert.match(out, /__bs_el\("out"\)\.classList\.contains\("a"\)/);
  assert.match(out, /__bs_el\("out"\)\.style\.setProperty\("color", "red"\)/);
  assert.match(out, /\(__bs_el\("out"\)\.style\.display = "none"\)/);
  assert.match(out, /\(__bs_el\("out"\)\.style\.display = ""\)/);
  assert.match(out, /__bs_el\("out"\)\.setAttribute\("data-x", "1"\)/);
  assert.match(out, /\(__bs_el\("out"\)\.getAttribute\("data-x"\) \?\? ""\)/);
  assert.match(out, /__bs_el\("out"\)\.addEventListener\("click", fn_go\)/);
  assert.match(out, /function __bs_el\(id\)/);
});

test('dom.* type errors are reported', () => {
  hasWebError('dom.setText("x");', "'dom.setText' expects 2 arguments, got 1");
  hasWebError('dom.setText("x", 5);', "argument 2 of 'dom.setText' must be string, got number");
  hasWebError('dom.setChecked("x", "yes");', "argument 2 of 'dom.setChecked' must be boolean, got string");
  hasWebError('dom.unknownThing("x");', "unknown web API 'dom.unknownThing'");
  hasWebError('let x = dom.getText("x");\nlet y: number = x;', "type mismatch");
  hasWebError('dom.on("b", "click", 5);', 'dom.on expects the name of a top-level function');
  hasWebError('dom.on("b", "click", nope);', "unknown event handler function 'nope'");
  hasWebError('function h(n: number): void { }\ndom.on("b", "click", h);', "event handler 'h' must take no parameters and return void");
  hasWebError('function h(): number { return 1; }\ndom.on("b", "click", h);', "event handler 'h' must take no parameters and return void");
  hasWebError('const x = dom;', "'dom' can only be used as dom.<function>(...)");
});

test('event handlers can call functions, use globals and console.log', () => {
  const out = compileWeb(
    `
    let n = 0;
    function helper(): void { console.log("clicked", n); }
    function onClick(): void { n += 1; helper(); }
    dom.on("btn", "click", onClick);
  `,
    { alwaysRunMain: true },
  ).js;
  assert.match(out, /function fn_onClick\(\) \{\n  v1_n \+= 1;\n  fn_helper\(\);\n\}/);
  assert.match(out, /console\.log\("clicked", v1_n\)/);
});

// ---------------------------------------------------------------- HTML transform + static build

test('transformHtml injects the module script tag and live reload snippet', () => {
  const html = '<html><body><h1>x</h1></body></html>';
  const dev = transformHtml(html, { liveReload: true });
  assert.match(dev, /<script type="module" src="\/app\.js"><\/script>/);
  assert.match(dev, /__bloodscript\/events/);
  assert.match(dev, /<\/script>\n<\/body>/);
  const prod = transformHtml(html, { liveReload: false });
  assert.match(prod, /<script type="module" src="\/app\.js"><\/script>/);
  assert.doesNotMatch(prod, /__bloodscript\/events/);
  // existing script reference: no duplicate tag
  const existing = '<html><body><script type="module" src="./app.js"></script></body></html>';
  assert.equal((transformHtml(existing, { liveReload: false }).match(/app\.js/g) ?? []).length, 1);
  // no </body>: appended
  const bare = '<h1>fragment</h1>';
  assert.match(transformHtml(bare, { liveReload: false }), /app\.js/);
});

test('buildWeb produces a static site from HTML + CSS + app.bloodscript', async () => {
  await withTempDir((dir) => {
    const out = path.join(dir, 'dist');
    const result = buildWeb({ root: COUNTER, outDir: out });
    assert.deepEqual(result.files, ['app.js', 'index.html', 'style.css']);
    const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
    assert.doesNotMatch(html, /__bloodscript\/events/);
    assert.match(html, /id="count"/);
    const js = fs.readFileSync(path.join(out, 'app.js'), 'utf8');
    assert.match(js, /function __bs_el\(id\)/);
    assert.match(js, /__bs_el\("inc"\)\.addEventListener\("click", fn_increment\)/);
    assert.match(js, /__bs_main\(\);\n$/);
    assert.ok(fs.readFileSync(path.join(out, 'style.css'), 'utf8').includes('--accent'));
    // the BloodScript source and any entry file are not shipped
    assert.ok(!fs.existsSync(path.join(out, 'app.bloodscript')));
  });
});

test('CLI: bloodscript web build writes dist/ and reports compile errors', async () => {
  await withTempDir((dir) => {
    const out = path.join(dir, 'site');
    const res = spawnSync(process.execPath, [CLI, 'web', 'build', COUNTER, '-o', out], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stdout, /ok: built /);
    assert.match(res.stdout, /index\.html/);
    assert.ok(fs.existsSync(path.join(out, 'app.js')));
    assert.ok(fs.existsSync(path.join(out, 'index.html')));
    assert.ok(fs.existsSync(path.join(out, 'style.css')));

    // broken project
    const bad = path.join(dir, 'bad');
    fs.mkdirSync(bad);
    fs.writeFileSync(path.join(bad, 'index.html'), '<html><body></body></html>');
    fs.writeFileSync(path.join(bad, 'app.bloodscript'), 'function f(): void { dom.setText("x", 5); }\n');
    const badRes = spawnSync(process.execPath, [CLI, 'web', 'build', bad], { encoding: 'utf8' });
    assert.equal(badRes.status, 1);
    assert.match(badRes.stderr, /app\.bloodscript:1:\d+: error: argument 2 of 'dom\.setText' must be string, got number/);
  });
});

// ---------------------------------------------------------------- dev server

test('dev server serves index.html, compiled app.js, static files and blocks traversal', async () => {
  const server = await startDevServer({ root: COUNTER, port: 0 });
  try {
    const index = await fetch(server.url + '/');
    assert.equal(index.status, 200);
    assert.match(index.headers.get('content-type') ?? '', /text\/html/);
    const html = await index.text();
    assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
    assert.match(html, /__bloodscript\/events/);
    assert.match(html, /id="count"/);

    const app = await fetch(server.url + '/app.js');
    assert.equal(app.status, 200);
    assert.match(app.headers.get('content-type') ?? '', /text\/javascript/);
    const js = await app.text();
    assert.match(js, /__bs_el\("inc"\)\.addEventListener\("click", fn_increment\)/);
    assert.match(js, /__bs_main\(\);\n$/);

    const css = await fetch(server.url + '/style.css');
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type') ?? '', /text\/css/);
    assert.match(await css.text(), /--accent/);

    const nope = await fetch(server.url + '/nope.txt');
    assert.equal(nope.status, 404);

    // the raw entry source is not served as a static file
    const source = await rawGet(server.port, '/app.bloodscript');
    assert.equal(source.status, 404);

    // encoded path traversal is refused (403) or normalized away
    const traversal = await rawGet(server.port, '/%2e%2e/%2e%2e/package.json');
    assert.ok(traversal.status === 403 || traversal.status === 404, `expected 403/404, got ${traversal.status}`);
    assert.ok(!traversal.body.includes('"bloodscript"'));

    // non-GET methods are rejected
    const post = await fetch(server.url + '/app.js', { method: 'POST' });
    assert.equal(post.status, 405);
  } finally {
    await server.close();
  }
});

test('dev server compiles on every request and reports errors as HTTP 500', async () => {
  await withTempDir(async (dir) => {
    fs.writeFileSync(path.join(dir, 'index.html'), '<html><body><div id="x">hi</div></body></html>');
    fs.writeFileSync(path.join(dir, 'app.bloodscript'), 'dom.setText("x", "ok");\n');
    const server = await startDevServer({ root: dir, port: 0 });
    try {
      const ok = await fetch(server.url + '/app.js');
      assert.equal(ok.status, 200);
      assert.match(await ok.text(), /__bs_el\("x"\)\.textContent = "ok"/);

      // introduce an error: the next request reports it
      fs.writeFileSync(path.join(dir, 'app.bloodscript'), 'dom.setText("x", 42);\n');
      const bad = await fetch(server.url + '/app.js');
      assert.equal(bad.status, 500);
      assert.match(bad.headers.get('content-type') ?? '', /text\/plain/);
      const body = await bad.text();
      assert.match(body, /app\.bloodscript:1:\d+: error: argument 2 of 'dom\.setText' must be string, got number/);

      // fix it: the next request compiles again
      fs.writeFileSync(path.join(dir, 'app.bloodscript'), 'dom.setText("x", "fixed");\n');
      const fixed = await fetch(server.url + '/app.js');
      assert.equal(fixed.status, 200);
      assert.match(await fixed.text(), /"fixed"/);
    } finally {
      await server.close();
    }
  });
});

test('dev server streams live-reload events over SSE when files change', async () => {
  await withTempDir(async (dir) => {
    fs.writeFileSync(path.join(dir, 'index.html'), '<html><body><div id="x">hi</div></body></html>');
    fs.writeFileSync(path.join(dir, 'app.bloodscript'), 'dom.setText("x", "v1");\n');
    const server = await startDevServer({ root: dir, port: 0 });
    try {
      const received: string[] = [];
      let onData: (() => void) | null = null;
      const req = http.get({ host: '127.0.0.1', port: server.port, path: '/__bloodscript/events' }, (res) => {
        assert.equal(res.statusCode, 200);
        assert.match(res.headers['content-type'] ?? '', /text\/event-stream/);
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          received.push(chunk);
          if (onData) onData();
        });
      });
      req.on('error', () => {});
      const waitFor = (predicate: () => boolean, ms: number): Promise<boolean> =>
        new Promise((resolve) => {
          const started = Date.now();
          const tick = (): void => {
            if (predicate()) return resolve(true);
            if (Date.now() - started > ms) return resolve(false);
            setTimeout(tick, 25);
          };
          onData = () => {
            if (predicate()) resolve(true);
          };
          tick();
        });
      assert.equal(await waitFor(() => received.join('').includes(': connected'), 3000), true, 'expected the SSE connect comment');
      const v0 = server.version;
      fs.writeFileSync(path.join(dir, 'style.css'), 'body { color: red; }\n');
      const reloaded = await waitFor(() => received.join('').includes('data: reload'), 5000);
      assert.equal(reloaded, true, `expected a reload event; got ${JSON.stringify(received.join(''))}`);
      assert.ok(server.version > v0, 'version counter should advance on file changes');
      req.destroy();
    } finally {
      await server.close();
    }
  });
});

// ---------------------------------------------------------------- Phase 12: async/await, fetch, JSON, timers, events, element handles

test('web mode: async/await, fetch and JSON values compile to JS runtime calls', () => {
  const out = compileWeb(
    `
    let count = 0;
    async function load(): Promise<void> {
        const res = await fetch("/api/notes");
        if (!res.ok) { return; }
        const data = JSON.parse(res.text);
        count = jsonLength(data);
    }
    async function add(text: string): Promise<void> {
        const res = await fetch("/api/notes", "POST", "application/json", JSON.stringify({ text: text }));
        console.log(res.status, jsonText(jsonField(JSON.parse(res.text), "added")));
    }
    function bump(): void { load(); }
    function tick(): void { count += 1; }
    function boot(): void {
        const id = setInterval(100, tick);
        clearInterval(id);
        setTimeout(250, bump);
        bump();
        add("hello");
    }
    boot();
    `,
    { alwaysRunMain: true },
  ).js;
  assert.match(out, /^async function fn_load\(\) \{/m);
  assert.match(out, /const v\d+_res = \(await __bs_fetch\("\/api\/notes"\)\);/, 'await + 1-arg fetch');
  assert.match(out, /__bs_json_parse\(v\d+_res\.text\)/, 'JSON.parse uses the safe runtime helper');
  assert.match(out, /v\d+_count = __bs_jlen\(v\d+_data\);/);
  assert.match(out, /\(await __bs_request\("\/api\/notes", "POST", "application\/json", JSON\.stringify\(__bs_jcanon\(\{ "text": v\d+_text \}\)\)\)\)/, '4-arg fetch + JSON.stringify');
  assert.match(out, /__bs_jtext\(__bs_jfield\(__bs_json_parse\(v\d+_res\.text\), "added"\)\)/);
  // fire-and-forget async calls in statement position are wrapped so rejections are logged
  assert.match(out, /function fn_bump\(\) \{\n  __bs_bg\(fn_load\(\)\);\n\}/);
  assert.match(out, /__bs_bg\(fn_add\("hello"\)\);/);
  assert.match(out, /const v\d+_id = setInterval\(\(\) => __bs_bg\(fn_tick\(\)\), 100\);/);
  assert.match(out, /clearInterval\(v\d+_id\);/);
  assert.match(out, /setTimeout\(\(\) => __bs_bg\(fn_bump\(\)\), 250\);/);
  // browser runtime helpers
  for (const helper of ['__bs_bg', '__bs_ev', '__bs_prevent', '__bs_stop', '__bs_fetch', '__bs_request', '__bs_json_parse', '__bs_jtext', '__bs_jfield', '__bs_jlen', '__bs_q', '__bs_create', '__bs_setprop', '__bs_on', '__bs_ls_get', '__bs_on_hash', '__bs_sse_open', '__bs_ws_open']) {
    assert.match(out, new RegExp(`function ${helper}\\(`), `expected helper ${helper}`);
  }
});

test('web mode: element handles and Event objects compile and type-check', () => {
  const out = compileWeb(
    `
    let last = "";
    function onSubmit(e: Event): void { e.preventDefault(); last = e.targetId + e.key; }
    async function onClick(e: Event): Promise<void> { e.stopPropagation(); last = e.value + e.data; }
    function draft(e: Event): void { localStorageSet("draft", e.value); const k = e.key; const c = e.clientX + e.clientY + e.button; const mods = e.shiftKey && e.ctrlKey && e.altKey && e.metaKey; const chk = e.checked; const t = e.type; }
    function build(): void {
        const list = dom.find("#list");
        dom.clear(list);
        const li = dom.create("li");
        li.id = "row-1";
        li.text = "hello";
        li.html = "<b>raw</b>";
        li.value = "v";
        li.checked = true;
        li.hidden = false;
        li.addClass("a");
        li.removeClass("b");
        const toggled = li.toggleClass("c");
        const has = li.hasClass("a");
        const at = li.attr("data-x");
        li.setAttr("data-x", "1");
        li.show();
        li.hide();
        li.on("click", onClick);
        dom.append(list, li);
    }
    dom.on("f", "submit", onSubmit);
    `,
    { alwaysRunMain: true },
  ).js;
  // event handlers with an Event parameter normalize the DOM event first; async handlers are wrapped
  assert.match(out, /__bs_el\("f"\)\.addEventListener\("submit", \(__bs_raw\) => fn_onSubmit\(__bs_ev\(__bs_raw\)\)\)/);
  assert.match(out, /async function fn_onClick\(v\d+_e\) \{/);
  assert.match(out, /__bs_stop\(v\d+_e\);/);
  // event fields + methods
  assert.match(out, /__bs_prevent\(v\d+_e\);/);
  assert.match(out, /v\d+_last = \(v\d+_e\.targetId \+ v\d+_e\.key\);/);
  assert.match(out, /v\d+_last = \(v\d+_e\.value \+ v\d+_e\.data\);/);
  // element handle operations
  assert.match(out, /const v\d+_list = __bs_q\("#list"\);/);
  assert.match(out, /__bs_clear_el\(v\d+_list\);/);
  assert.match(out, /const v\d+_li = __bs_create\("li"\);/);
  assert.match(out, /__bs_setprop\(v\d+_li, "id", "row-1"\);/);
  assert.match(out, /__bs_setprop\(v\d+_li, "text", "hello"\);/);
  assert.match(out, /__bs_setprop\(v\d+_li, "html", "<b>raw<\/b>"\);/);
  assert.match(out, /__bs_setprop\(v\d+_li, "value", "v"\);/);
  assert.match(out, /__bs_setprop\(v\d+_li, "checked", true\);/);
  assert.match(out, /__bs_setprop\(v\d+_li, "hidden", false\);/);
  assert.match(out, /__bs_class\(v\d+_li, "a", "add"\);/);
  assert.match(out, /__bs_class\(v\d+_li, "b", "remove"\);/);
  assert.match(out, /const v\d+_toggled = __bs_class\(v\d+_li, "c", "toggle"\);/);
  assert.match(out, /const v\d+_has = __bs_class\(v\d+_li, "a", "has"\);/);
  assert.match(out, /const v\d+_at = __bs_attr\(v\d+_li, "data-x"\);/);
  assert.match(out, /__bs_setattr\(v\d+_li, "data-x", "1"\);/);
  assert.match(out, /__bs_show_el\(v\d+_li\);/);
  assert.match(out, /__bs_hide_el\(v\d+_li\);/);
  assert.match(out, /__bs_on\(v\d+_li, "click", fn_onClick, true, true\)/);
  assert.match(out, /__bs_append\(v\d+_list, v\d+_li\);/);
  // reading element properties and dom.* handle helpers
  const readOut = compileWeb(
    `
    function read(): void {
        const el = dom.find("#a");
        const t = el.text + el.html + el.value + el.id;
        const b = el.checked && el.hidden;
        const all = dom.findAll(".item");
        const n = all.length;
        dom.append(dom.find("#p"), el);
        dom.remove(el);
        dom.text(el, "x");
        dom.setHtmlOf(el, "<i>y</i>");
        const p = dom.attrOf(el, "title");
        const tc = dom.toggleClassOf(el, "on");
        const hc = dom.hasClassOf(el, "on");
    }
    `,
    { alwaysRunMain: true },
  ).js;
  assert.match(readOut, /__bs_get\(v\d+_el, "text"\) \+ __bs_get\(v\d+_el, "html"\)\) \+ __bs_get\(v\d+_el, "value"\)\) \+ __bs_get\(v\d+_el, "id"\)/);
  assert.match(readOut, /const v\d+_all = __bs_qa\("\.item"\);/);
  assert.match(readOut, /__bs_append\(__bs_q\("#p"\), v\d+_el\);/);
  assert.match(readOut, /__bs_remove_el\(v\d+_el\);/);
  assert.match(readOut, /__bs_setprop\(v\d+_el, "text", "x"\);/);
  assert.match(readOut, /__bs_setprop\(v\d+_el, "html", "<i>y<\/i>"\);/);
  assert.match(readOut, /const v\d+_tc = __bs_class\(v\d+_el, "on", "toggle"\);/);

  // type errors
  hasWebError('function f(): void { const x = await fetch("/a"); }', "'await' can only be used inside an async function");
  hasWebError('async function f(): void { }', "async function 'f' must declare a Promise<T> return type");
  hasWebError('function f(): Promise<void> { }', "function 'f' returns Promise<void> but is not async");
  hasWebError('async function f(): Promise<string> { const n = await 5; return "x"; }', "'await' needs a Promise<T>, got number");
  hasWebError('async function f(): Promise<string> { }', "missing return: function 'f' must return");
  hasWebError('async function f(): Promise<string> { return 5; }', "function 'f' must return string (or Promise<string>), got number");
  hasWebError('async function g(): Promise<number> { return 1; }\nasync function f(): Promise<string> { return g(); }', "got Promise<number> (did you forget 'await'?)");
  hasWebError('async function f(): Promise<void> { const r = await fetch("/a"); const n: number = r.status; }\nasync function g(): Promise<void> { const r = await fetch("/a"); const s: string = r; }', "type mismatch: 's' is annotated as string but its initializer has type { ok: boolean, status: number, text: string }");
  hasWebError('function f(): void { const r = fetch(5); }', "argument 1 (url) of 'fetch' must be string, got number");
  hasWebError('function f(): void { const r = fetch("/a", "POST"); }', "'fetch' expects 1 argument (url) or 4 arguments (url, method, contentType, body), got 2");
  hasWebError('setTimeout(100, nope);', "unknown event handler function 'nope'");
  hasWebError('function h(n: number): void { }\nsetTimeout(1, h);', "timer handler 'h' must take no parameters and return void");
  hasWebError('setInterval("x", f);', "argument 1 of 'setInterval' must be number, got string");
  hasWebError('localStorageSet("a", 5);', "argument 2 of 'localStorageSet' must be string, got number");
  hasWebError('const x = JSON.parse(5);', "argument 1 of 'JSON.parse' must be string, got number");
  hasWebError('const s = JSON.stringify(fetch("/x"));', "JSON.stringify cannot serialize a value of type Promise<{ ok: boolean, status: number, text: string }>");
  hasWebError('JSON.nope();', "unknown JSON method 'JSON.nope'");
  hasWebError('const J = JSON;', "'JSON' can only be used as JSON.parse(...) or JSON.stringify(...)");
  hasWebError('function f(): void { const el = dom.create("div"); const s = JSON.stringify(el); }', "JSON.stringify cannot serialize a value of type Element");
  hasWebError('function f(): void { const el = dom.find("#a"); el.nope = "x"; }', "element has no assignable property 'nope'");
  hasWebError('function f(): void { const el = dom.find("#a"); el.text = 5; }', "cannot assign a value of type number to a target of type string");
  hasWebError('function f(): void { const el = dom.find("#a"); el.text += "x"; }', "only '=' assignment is supported on element properties, got '+='");
  hasWebError('function f(): void { const el = dom.find("#a"); el.nope(); }', "element has no method 'nope'");
  hasWebError('function f(): void { dom.append(dom.find("#a"), "x"); }', "argument 2 of 'dom.append' must be Element, got string");
  hasWebError('function f(): void { const els = dom.findAll(".x"); const n: number = els[0]; }', "type mismatch: 'n' is annotated as number but its initializer has type Element");
  hasWebError('function f(): void { const el = dom.find("#a"); const s = `${el}`; }', "cannot interpolate a value of type Element");
  hasWebError('function h(e: Event): void { const n: number = e.key; }\ndom.on("b", "click", h);', "type mismatch: 'n' is annotated as number but its initializer has type string");
  hasWebError('function h(e: Event): void { e.preventDefault(1); }\ndom.on("b", "click", h);', "'preventDefault' expects 0 arguments, got 1");
  hasWebError('function h(e: Event): void { e.nope(); }\ndom.on("b", "click", h);', "event has no method 'nope'");
  hasWebError('function h(e: Event): void {}\nfunction b(): void {}\ndom.on("b", "click", h);\nconst el = dom.find("#x"); el.on("click", b); el.on("click", 5);', "element.on expects the name of a top-level function");
  hasWebError('function h(): number { return 1; }\nfunction f(): void { setTimeout(1, h); }', "timer handler 'h' must take no parameters and return void");
});

test('web APIs are rejected outside web mode and on the WASM web backend', () => {
  const strictErrors = (src: string): string[] => {
    try {
      compileAll(src);
      return [];
    } catch (e) {
      if (e instanceof CompileError) return e.diagnostics.map((d) => d.message);
      throw e;
    }
  };
  const has = (src: string, fragment: string): void => {
    const es = strictErrors(src);
    assert.ok(es.some((m) => m.includes(fragment)), `expected ${JSON.stringify(fragment)} in:\n${es.join('\n') || '(none)'}`);
  };
  has('function f(): void { }\nsetTimeout(10, f);', "'setTimeout' is a web API and is only available when compiling for the web with the JavaScript backend");
  has('function f(): void { const r = fetch("/a"); }', "'fetch' is a web API and is only available when compiling for the web with the JavaScript backend");
  has('const x = JSON.parse(1);', "argument 1 of 'JSON.parse' must be string, got number");
  has('let e: Event; let el: Element; let j: Json; let p: Promise<void>;', "'Event' is only available in web mode");
  has('async function f(): Promise<void> { }', 'async functions are only available in web mode');
  has('import { x } from "./lib.bloodscript";', 'imports are only resolved in file-based compiles');

  const wasmErrors = (src: string): string[] => {
    try {
      compileWebWasm(src);
      return [];
    } catch (e) {
      if (e instanceof CompileError) return e.diagnostics.map((d) => d.message);
      throw e;
    }
  };
  for (const [src, fragment] of [
    ['async function f(): Promise<void> { }', 'async function \'f\' is not supported by the WASM web backend'],
    ['let x = 0;\nasync function f(): Promise<void> { x = 1; }\nf();', 'Promise<void> is not supported by the WASM web backend'],
    ['function f(): void { const r = fetch("/a"); }', "'fetch' is not supported by the WASM web backend"],
    ['function f(): void { }\nsetTimeout(10, f);', "'setTimeout' is not supported by the WASM web backend"],
    ['function f(): void { localStorageSet("k", "v"); }', "'localStorageSet' is not supported by the WASM web backend"],
    ['function h(e: Event): void { e.preventDefault(); }\ndom.on("b", "click", h);', 'event handlers with an Event parameter or async handlers are not supported by the WASM web backend'],
    ['function f(): void { const el = dom.find("#a"); el.text = "x"; }', "'dom.find' (element handles) is not supported by the WASM web backend"],
    ['function f(): void { const d = JSON.parse("{}"); }', "'JSON.parse' is not supported by the WASM web backend"],
  ] as const) {
    const es = wasmErrors(src);
    assert.ok(es.some((m) => m.includes(fragment)), `expected ${JSON.stringify(fragment)} in:\n${es.join('\n') || '(none)'}`);
    assert.ok(es.every((m) => m.includes('JavaScript web backend') || m.includes('JavaScript-backend')), 'every message should point at the JS backend');
  }
});

// ---------------------------------------------------------------- Phase 12: modules / imports

function webProjectError(dir: string, entry: string): string[] {
  try {
    compileWebProject(path.join(dir, entry), { alwaysRunMain: true, rootDir: dir, entryOut: 'app.js' });
    return [];
  } catch (e) {
    if (e instanceof CompileError) return e.diagnostics.map((d) => `${d.line}:${d.col}: ${d.message}`);
    throw e;
  }
}

function hasProjectError(dir: string, entry: string, fragment: string): void {
  const es = webProjectError(dir, entry);
  assert.ok(es.some((m) => m.includes(fragment)), `expected ${JSON.stringify(fragment)} in:\n${es.join('\n') || '(none)'}`);
}

test('web modules: imports resolve, compile and run as native ES modules', async () => {
  await withTempDir(async (dir) => {
    fs.mkdirSync(path.join(dir, 'lib'));
    fs.writeFileSync(path.join(dir, 'lib', 'inner.bloodscript'), 'const suffix = "!";\nfunction shout(s: string): string { return s + suffix; }\nlet hidden = 1;\n');
    fs.writeFileSync(
      path.join(dir, 'lib', 'format.bloodscript'),
      'import { shout } from "./inner.bloodscript";\nconst prefix = ">> ";\nfunction label(name: string): string { return prefix + shout(name); }\n',
    );
    fs.writeFileSync(
      path.join(dir, 'app.bloodscript'),
      `import { label, prefix } from "./lib/format.bloodscript";
import { shout as yell } from "./lib/inner.bloodscript";

async function compute(): Promise<string> {
    const data = JSON.parse("{\\"name\\": \\"ada\\", \\"tags\\": [1, 2, 3]}");
    return label(jsonText(jsonField(data, "name")) + ":" + jsonLength(jsonField(data, "tags")));
}

async function run(): Promise<void> {
    const msg = await compute();
    console.log(msg, prefix, yell("z"));
    setTimeout(20, done);
}

function done(): void {
    console.log("done");
}

run();
`,
    );
    const proj = compileWebProject(path.join(dir, 'app.bloodscript'), { alwaysRunMain: true, rootDir: dir, entryOut: 'app.js' });
    assert.equal(proj.entryRel, 'app.js');
    assert.deepEqual(proj.modules.map((m) => m.rel).sort(), ['lib/format.js', 'lib/inner.js']);
    assert.match(proj.entryJs, /^import \{ label as __imp1_label \} from "\.\/lib\/format\.js";$/m);
    assert.match(proj.entryJs, /^import \{ prefix as __imp2_prefix \} from "\.\/lib\/format\.js";$/m);
    assert.match(proj.entryJs, /^import \{ shout as __imp3_yell \} from "\.\/lib\/inner\.js";$/m);
    assert.match(proj.entryJs, /__imp1_label\(/, 'imported functions are called through their import binding');
    assert.match(proj.entryJs, /__imp2_prefix/, 'imported consts are referenced through their import binding');
    const formatJs = proj.modules.find((m) => m.rel === 'lib/format.js')!.js;
    assert.match(formatJs, /^import \{ shout as __imp1_shout \} from "\.\/inner\.js";$/m, 'nested module imports are rewritten relative to the module output');
    assert.match(formatJs, /export \{ fn_label as label, v\d+_prefix as prefix \};/, 'functions and consts are exported under their original names');
    assert.doesNotMatch(formatJs, /export \{[^}]*hidden/, 'mutable top-level variables are not exported');
    assert.match(proj.entryJs, /__bs_main\(\);\n$/, 'browser modules run their top-level code on evaluation');

    // Write the module graph and run the entry with Node (no DOM APIs are called by this program).
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}');
    fs.writeFileSync(path.join(dir, 'app.js'), proj.entryJs);
    for (const m of proj.modules) {
      fs.mkdirSync(path.dirname(path.join(dir, m.rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, m.rel), m.js);
    }
    const res = spawnSync(process.execPath, [path.join(dir, 'app.js')], { encoding: 'utf8', cwd: dir });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.replace(/\r\n/g, '\n'), '>> ada:3! >>  z!\ndone\n');

    // Compiling from source text (no file) cannot resolve imports: clear hint.
    hasWebError('import { x } from "./lib.bloodscript";\nx();', 'imports need a file-based compile');
  });
});

test('web modules: import errors are reported with positions', async () => {
  await withTempDir((dir) => {
    const write = (rel: string, content: string): void => {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), content);
    };
    write('lib/ok.bloodscript', 'const c = "x";\nfunction helper(a: number): number { return a + 1; }\nlet secret = 1;\n');
    // missing export / private let
    write('app.bloodscript', 'import { nope } from "./lib/ok.bloodscript";\n');
    hasProjectError(dir, 'app.bloodscript', "module './lib/ok.bloodscript' has no export named 'nope' (exported functions: helper; exported consts: c)");
    write('app.bloodscript', 'import { secret } from "./lib/ok.bloodscript";\n');
    hasProjectError(dir, 'app.bloodscript', "has no export named 'secret'");
    // missing module / bad extension / escaping the root
    write('app.bloodscript', 'import { x } from "./lib/missing.bloodscript";\n');
    hasProjectError(dir, 'app.bloodscript', "module not found: './lib/missing.bloodscript'");
    write('app.bloodscript', 'import { x } from "./lib/ok";\n');
    hasProjectError(dir, 'app.bloodscript', "import path './lib/ok' must end with .bloodscript or .bs");
    write('outside.bloodscript', 'function out(): void { }\n');
    write('proj/app.bloodscript', 'import { out } from "../outside.bloodscript";\n');
    hasProjectError(path.join(dir, 'proj'), 'app.bloodscript', 'is outside the project root');
    // errors inside an imported module point at the import site with module positions
    write('lib/bad.bloodscript', 'function broken(): number {\n  return "not a number";\n}\n');
    write('app.bloodscript', 'import { broken } from "./lib/bad.bloodscript";\n');
    hasProjectError(dir, 'app.bloodscript', 'bad.bloodscript:2:10: function \'broken\' must return number, got string');
    // import cycles
    write('lib/a.bloodscript', 'import { b } from "./b.bloodscript";\nconst x = 1;\n');
    write('lib/b.bloodscript', 'import { a } from "./a.bloodscript";\nconst y = 2;\n');
    write('app.bloodscript', 'import { b } from "./lib/a.bloodscript";\n');
    hasProjectError(dir, 'app.bloodscript', 'import cycle: a.bloodscript -> b.bloodscript -> a.bloodscript');
    // duplicate / conflicting names
    write('app.bloodscript', 'import { helper } from "./lib/ok.bloodscript";\nimport { helper } from "./lib/ok.bloodscript";\n');
    hasProjectError(dir, 'app.bloodscript', "'helper' is already declared in this module");
    write('app.bloodscript', 'import { helper } from "./lib/ok.bloodscript";\nfunction helper(): void { }\n');
    hasProjectError(dir, 'app.bloodscript', "function 'helper' conflicts with an imported name in this module");
    // nested import
    write('app.bloodscript', 'function f(): void {\n  import { helper } from "./lib/ok.bloodscript";\n  helper(1);\n}\n');
    hasProjectError(dir, 'app.bloodscript', 'imports are only allowed at the top level of a web module');
    // using imported names with wrong types still checks
    write('app.bloodscript', 'import { helper, c } from "./lib/ok.bloodscript";\nfunction f(): void { const n: string = helper(1); const m: number = c; }\n');
    hasProjectError(dir, 'app.bloodscript', "type mismatch: 'n' is annotated as string but its initializer has type number");
    hasProjectError(dir, 'app.bloodscript', "type mismatch: 'm' is annotated as number but its initializer has type string");
  });
});

test('dev server and web build handle multi-module projects', async () => {
  await withTempDir(async (dir) => {
    fs.mkdirSync(path.join(dir, 'lib'));
    fs.writeFileSync(path.join(dir, 'index.html'), '<html><body><div id="x"></div></body></html>');
    fs.writeFileSync(path.join(dir, 'lib', 'greet.bloodscript'), 'const who = "world";\nfunction greet(): string { return "hello " + who; }\n');
    fs.writeFileSync(path.join(dir, 'app.bloodscript'), 'import { greet } from "./lib/greet.bloodscript";\ndom.setText("x", greet());\n');

    // static build: entry + module compiled, second module emitted at its relative path, sources not shipped
    const out = path.join(dir, 'dist');
    const built = buildWeb({ root: dir, outDir: out });
    assert.deepEqual(built.files, ['app.js', 'index.html', 'lib/greet.js']);
    assert.ok(!fs.existsSync(path.join(out, 'app.bloodscript')));
    assert.ok(!fs.existsSync(path.join(out, 'lib', 'greet.bloodscript')));
    assert.match(fs.readFileSync(path.join(out, 'app.js'), 'utf8'), /import \{ greet as __imp1_greet \} from "\.\/lib\/greet\.js";/);
    assert.match(fs.readFileSync(path.join(out, 'lib', 'greet.js'), 'utf8'), /function fn_greet\(\)/);

    // dev server: /app.js imports /lib/greet.js which compiles on request; .bloodscript sources are 404
    const server = await startDevServer({ root: dir, port: 0 });
    try {
      const app = await fetch(server.url + '/app.js');
      assert.equal(app.status, 200);
      assert.match(await app.text(), /from "\.\/lib\/greet\.js"/);
      const mod = await fetch(server.url + '/lib/greet.js');
      assert.equal(mod.status, 200);
      assert.match(mod.headers.get('content-type') ?? '', /text\/javascript/);
      const modJs = await mod.text();
      assert.match(modJs, /function fn_greet\(\) \{\n  return \("hello " \+ v\d+_who\);\n\}/);
      assert.match(modJs, /export \{ fn_greet as greet, v\d+_who as who \};/);
      assert.match(modJs, /__bs_main\(\);\n$/, 'imported modules run their top-level code on load');
      assert.equal((await fetch(server.url + '/lib/greet.bloodscript')).status, 404);
      assert.equal((await fetch(server.url + '/app.bloodscript')).status, 404);
      // a broken module reports its own diagnostics at its URL; the importing entry reports them at the import line
      fs.writeFileSync(path.join(dir, 'lib', 'greet.bloodscript'), 'function greet(): number { return "x"; }\n');
      const badMod = await fetch(server.url + '/lib/greet.js');
      assert.equal(badMod.status, 500);
      assert.match(await badMod.text(), /greet\.bloodscript:1:\d+: error: function 'greet' must return number, got string/);
      const badApp = await fetch(server.url + '/app.js');
      assert.equal(badApp.status, 500);
      assert.match(await badApp.text(), /app\.bloodscript:1:1: error: greet\.bloodscript:1:\d+: function 'greet' must return number, got string/);
    } finally {
      await server.close();
    }
  });
});

test('CLI: bloodscript build --target js writes imported modules next to the output', async () => {
  await withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, 'lib'));
    fs.writeFileSync(path.join(dir, 'lib', 'math.bs'), 'const base = 10;\nfunction addBase(n: number): number { return n + base; }\n');
    fs.writeFileSync(path.join(dir, 'main.bs'), 'import { addBase } from "./lib/math.bs";\nconsole.log(addBase(5));\n');
    const out = path.join(dir, 'out', 'main.mjs');
    const res = spawnSync(process.execPath, [CLI, 'build', path.join(dir, 'main.bs'), '--target', 'js', '-o', out], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stdout, /ok: built .* \(JavaScript module \+ 1 imported module\)/);
    assert.ok(fs.existsSync(out));
    assert.ok(fs.existsSync(path.join(dir, 'out', 'lib', 'math.js')));
    assert.match(fs.readFileSync(out, 'utf8'), /from "\.\/lib\/math\.js"/);
    const run = spawnSync(process.execPath, [out], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), '15');
  });
});
