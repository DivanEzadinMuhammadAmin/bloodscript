// Real-browser tests for the BloodScript web layer (Playwright/Chromium).
// Automatically skipped when Playwright is not installed on the machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWeb } from '../src/webbuild.ts';
import { startDevServer } from '../src/devserver.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const COUNTER = path.join(ROOT, 'examples', 'web', 'counter');
const NOTES_SPA = path.join(ROOT, 'examples', 'web', 'notes');
const NOTES_API = path.join(ROOT, 'examples', 'server', 'notes');
const CLI = path.join(ROOT, 'src', 'cli.ts');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function loadPlaywright(): { chromium: { launch(opts: { headless: boolean }): Promise<any> } } | null {
  const candidates = [import.meta.url, path.join(os.homedir(), 'package.json')];
  for (const c of candidates) {
    try {
      return createRequire(c)('playwright');
    } catch {
      // try next location
    }
  }
  return null;
}

const playwright = loadPlaywright();
const skip = playwright ? false : 'playwright is not installed (npm i -g playwright)';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

function serveStatic(dir: string): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === '/') pathname = '/index.html';
      const file = path.join(dir, path.normalize(pathname));
      if (!file.startsWith(dir + path.sep) || !fs.existsSync(file)) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    } catch {
      res.writeHead(500);
      res.end('error');
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}

async function runCounterChecks(page: any): Promise<void> {
  const text = (sel: string): Promise<string> => page.textContent(sel);
  const hasClass = (sel: string, cls: string): Promise<boolean> =>
    page.evaluate(([s, c]: [string, string]) => document.querySelector(s)!.classList.contains(c), [sel, cls]);

  // initial render
  assert.equal(await text('#count'), '0');
  assert.equal(await text('#greeting'), 'Hello, World!');
  assert.equal(await text('#step'), 'Step: 1');
  assert.match(await text('#hint'), /At zero/);
  assert.equal(await hasClass('#count', 'positive'), false);
  assert.equal(await hasClass('#count', 'negative'), false);

  // increment / decrement / positive class
  await page.click('#inc');
  await page.click('#inc');
  assert.equal(await text('#count'), '2');
  assert.equal(await hasClass('#count', 'positive'), true);
  assert.equal(await hasClass('#count', 'negative'), false);
  assert.equal(await text('#hint'), 'Counting by 1: now at 2.');

  // step cycles 1 -> 5 -> 10 -> 1
  await page.click('#step');
  assert.equal(await text('#step'), 'Step: 5');
  await page.click('#inc');
  assert.equal(await text('#count'), '7');
  await page.click('#dec');
  assert.equal(await text('#count'), '2');
  await page.click('#step');
  assert.equal(await text('#step'), 'Step: 10');
  await page.click('#step');
  assert.equal(await text('#step'), 'Step: 1');

  // reset, then negative numbers with the negative class
  await page.click('#reset');
  assert.equal(await text('#count'), '0');
  assert.equal(await hasClass('#count', 'positive'), false);
  await page.click('#step'); // step is now 5
  await page.click('#dec');
  assert.equal(await text('#count'), '-5');
  assert.equal(await hasClass('#count', 'negative'), true);
  assert.equal(await text('#hint'), 'Counting by 5: now at -5.');

  // input event + dom.getValue
  await page.fill('#name', 'Ada');
  assert.equal(await text('#greeting'), 'Hello, Ada!');
  await page.fill('#name', '');
  assert.equal(await text('#greeting'), 'Hello, stranger!');

  // class toggle + text update
  assert.equal(await hasClass('#page', 'dark'), false);
  await page.click('#theme');
  assert.equal(await hasClass('#page', 'dark'), true);
  assert.equal(await text('#theme'), 'Switch to light mode');
  await page.click('#theme');
  assert.equal(await hasClass('#page', 'dark'), false);
  assert.equal(await text('#theme'), 'Toggle dark mode');
}

async function gotoApp(page: any, url: string, wasm: boolean): Promise<void> {
  await page.goto(url + '/');
  if (wasm) {
    // The WASM backend boots asynchronously (fetch + instantiate + bs_main) and sets data-bs-ready.
    await page.waitForFunction(() => document.documentElement.dataset.bsReady === '1', { timeout: 20000 });
  }
}

async function runPageTest(url: string, wasm: boolean): Promise<void> {
  const browser = await playwright!.chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push(String(e)));
    page.on('console', (m: any) => {
      if (m.type() === 'error') errors.push(m.text());
    });
    await gotoApp(page, url, wasm);
    await runCounterChecks(page);
    assert.deepEqual(errors, [], 'expected no console or page errors');
  } finally {
    await browser.close();
  }
}

test('browser: counter app via the JS backend dev server', { skip }, async () => {
  const server = await startDevServer({ root: COUNTER, port: 0 });
  try {
    await runPageTest(server.url, false);
  } finally {
    await server.close();
  }
});

test('browser: counter app via the WASM backend dev server', { skip }, async () => {
  const server = await startDevServer({ root: COUNTER, port: 0, backend: 'wasm' });
  try {
    await runPageTest(server.url, true);
  } finally {
    await server.close();
  }
});

async function runProductionTest(backend: 'js' | 'wasm'): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-site-'));
  const out = path.join(dir, 'dist');
  let site: { url: string; close(): Promise<void> } | null = null;
  try {
    buildWeb({ root: COUNTER, outDir: out, backend });
    site = await serveStatic(out);
    await runPageTest(site.url, backend === 'wasm');
    // production pages must not reference the live-reload stream
    const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    assert.equal(html.includes('__bloodscript/events'), false);
  } finally {
    if (site) await site.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('browser: production JS build works from a static server', { skip }, async () => {
  await runProductionTest('js');
});

test('browser: production WASM build works from a static server', { skip }, async () => {
  await runProductionTest('wasm');
});

// ---------------------------------------------------------------- Phase 12: notes SPA against the BloodScript notes API server

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      s.close(() => resolve(port));
    });
  });
}

interface NotesApi {
  base: string;
  port: number;
  stop(): Promise<void>;
}

/** Builds examples/server/notes with Blood and starts it in a fresh working directory (empty notes.txt). */
async function startNotesApi(workDir: string): Promise<NotesApi> {
  const exe = path.join(workDir, 'notes-server.exe');
  const build = spawnSync(process.execPath, [CLI, 'build', path.join(NOTES_API, 'server.bloodscript'), '--target', 'server', '-o', exe], { encoding: 'utf8' });
  if (build.status !== 0) throw new Error(`notes server build failed:\n${build.stdout}${build.stderr}`);
  const apiDir = path.join(workDir, 'api');
  fs.mkdirSync(apiDir, { recursive: true });
  const port = await freePort();
  const child: ChildProcess = spawn(exe, [], {
    cwd: apiDir,
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  child.stderr?.on('data', (d: Buffer) => (err += d.toString('utf8')));
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) break;
    try {
      const r = await fetch(base + '/about');
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {
      // retry
    }
    await sleep(50);
  }
  if (!ready) {
    child.kill();
    throw new Error(`notes API server did not start (${err})`);
  }
  return {
    base,
    port,
    stop: async () => {
      if (child.exitCode === null) {
        child.kill();
        for (let i = 0; i < 40 && child.exitCode === null; i++) await sleep(25);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
      await sleep(40);
    },
  };
}

test('browser: notes SPA (async/await, fetch, JSON, event objects, element handles, timers, localStorage, modules) against the BloodScript notes server', { skip }, async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-spa-'));
  let api: NotesApi | null = null;
  let site: http.Server | null = null;
  let browser: any = null;
  try {
    api = await startNotesApi(work);
    const dist = path.join(work, 'dist');
    const built = buildWeb({ root: NOTES_SPA, outDir: dist });
    assert.deepEqual(built.files, ['app.js', 'index.html', 'lib/format.js', 'style.css']);
    // Static host for the built SPA + same-origin proxy for /api/* to the BloodScript server.
    const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
    site = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname.startsWith('/api/')) {
        const proxy = http.request({ host: '127.0.0.1', port: api!.port, path: req.url, method: req.method, headers: req.headers }, (pr) => {
          res.writeHead(pr.statusCode ?? 502, pr.headers);
          pr.pipe(res);
        });
        proxy.on('error', () => {
          res.writeHead(502);
          res.end('bad gateway');
        });
        req.pipe(proxy);
        return;
      }
      const rel = url.pathname === '/' ? '/index.html' : url.pathname;
      const file = path.join(dist, rel);
      if (!file.startsWith(dist + path.sep) || !fs.existsSync(file)) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    });
    await new Promise<void>((resolve) => site!.listen(0, '127.0.0.1', () => resolve()));
    const port = (site.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    browser = await playwright!.chromium.launch({ headless: true });
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push('pageerror: ' + String(e)));
    page.on('console', (m: any) => {
      if (m.type() === 'error') errors.push('console: ' + m.text());
    });
    const text = (sel: string): Promise<string> => page.textContent(sel);
    const count = (sel: string): Promise<number> => page.locator(sel).count();

    // 1. initial load: fetch /api/notes on startup -> empty list, auto-refresh timer running
    await page.goto(base + '/');
    await page.waitForFunction(() => document.getElementById('status')!.textContent!.includes('0 notes'), null, { timeout: 5000 });
    assert.equal(await text('#status'), '0 notes · sync #1');
    assert.equal(await text('#meta'), 'Auto-refresh every 5s (timer #1)');
    assert.equal(await page.evaluate(() => document.getElementById('empty')!.hidden), false);
    assert.equal(await text('#title'), 'Notes');
    assert.equal(await page.evaluate(() => localStorage.getItem('notes-draft')), null);

    // 2. input event (event.value) keeps the draft in localStorage; Escape (event.key) clears it
    await page.fill('#note-input', 'Buy milk');
    assert.equal(await page.evaluate(() => localStorage.getItem('notes-draft')), 'Buy milk');
    await page.press('#note-input', 'Escape');
    assert.equal(await page.inputValue('#note-input'), '');
    assert.equal(await page.evaluate(() => localStorage.getItem('notes-draft')), null);

    // 3. form submit without reload: event.preventDefault + await fetch POST + reload list
    await page.fill('#note-input', 'Buy milk');
    await page.press('#note-input', 'Enter');
    await page.waitForFunction(() => document.querySelectorAll('#list li').length === 1, null, { timeout: 5000 });
    assert.equal(await text('#status'), '1 note · sync #2');
    assert.equal(await text('#note-0'), 'Buy milk');
    assert.equal(await page.inputValue('#note-input'), '');
    assert.equal(await page.evaluate(() => document.getElementById('empty')!.hidden), true);
    assert.equal(page.url(), base + '/', 'form submit must not navigate');

    // 4. XSS-ish note is rendered as text (element handle textContent), never as HTML
    const tricky = '<img src=x onerror="window.__xss=1"> second';
    await page.fill('#note-input', tricky);
    await page.click('#add-btn');
    await page.waitForFunction(() => document.querySelectorAll('#list li').length === 2, null, { timeout: 5000 });
    assert.equal(await text('#note-1'), tricky);
    assert.equal(await count('#list img'), 0);
    assert.equal(await page.evaluate(() => (window as any).__xss ?? null), null);
    assert.equal(await page.getAttribute('#note-1', 'title'), 'Click me'); // li.setAttr from the create loop
    assert.equal(await text('#status'), '2 notes · sync #3');

    // 5. click handler receives an Event object: targetId + mouse coordinates
    await page.click('#note-1');
    assert.match(await text('#meta'), /last click: note-1 at \(\d+, \d+\)/);

    // 6. manual refresh button -> re-fetch, sync counter advances
    await page.click('#refresh-btn');
    await page.waitForFunction(() => document.getElementById('status')!.textContent === '2 notes · sync #4', null, { timeout: 5000 });

    // 7. auto-refresh timer (setInterval, 5 s): a note added from another client appears without interaction
    const res = await fetch(api.base + '/api/notes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'from another browser' }) });
    assert.equal(res.status, 201);
    await res.text();
    await page.waitForFunction(() => document.querySelectorAll('#list li').length === 3, null, { timeout: 9000 });
    assert.equal(await text('#note-2'), 'from another browser');
    assert.equal(await text('#status'), '3 notes · sync #5');

    // 8. pause / resume the interval timer (clearInterval + setInterval)
    await page.click('#auto-btn');
    assert.equal(await text('#meta'), 'Auto-refresh paused · last click: note-1 at ' + (await text('#meta')).split('last click: note-1 at ')[1]);
    assert.equal(await text('#auto-btn'), 'Resume auto-refresh');
    const res2 = await fetch(api.base + '/api/notes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'while paused' }) });
    assert.equal(res2.status, 201);
    await res2.text();
    await sleep(1500);
    assert.equal(await count('#list li'), 3, 'paused timer must not refresh the list');
    await page.click('#auto-btn');
    assert.equal(await text('#auto-btn'), 'Pause auto-refresh');
    assert.match(await text('#meta'), /Auto-refresh every 5s \(timer #2\)/);
    await page.click('#refresh-btn');
    await page.waitForFunction(() => document.querySelectorAll('#list li').length === 4, null, { timeout: 5000 });
    assert.equal(await text('#note-3'), 'while paused');

    // 9. draft survives a reload (localStorage read at startup) and the list is fetched again
    await page.fill('#note-input', 'draft survives');
    await page.reload();
    await page.waitForFunction(() => document.getElementById('status')!.textContent.includes('4 notes'), null, { timeout: 5000 });
    assert.equal(await page.inputValue('#note-input'), 'draft survives');
    assert.equal(await count('#list li'), 4);
    assert.equal(await text('#status'), '4 notes · sync #1');
    assert.deepEqual(errors, [], 'expected no page or console errors');
  } finally {
    if (browser) await browser.close();
    if (site) {
      site.closeAllConnections?.();
      await new Promise<void>((resolve) => site!.close(() => resolve()));
    }
    if (api) await api.stop();
    fs.rmSync(work, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Phase 12: element handles, events, storage, router, JSON, SSE/WebSocket

function wsFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  assert.ok(payload.length < 126);
  return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
}

test('browser: element handles, Event objects, storage, router, JSON, timers, SSE and WebSocket', { skip }, async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-webapis-'));
  const proj = path.join(work, 'site');
  fs.mkdirSync(path.join(proj, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'lib', 'util.bloodscript'), 'const tag = "ok";\nfunction twice(n: number): number { return n + n; }\n');
  fs.writeFileSync(
    path.join(proj, 'index.html'),
    `<!doctype html>
<html><body>
<h1>web apis</h1>
<div id="results">
  <span id="elems"></span>|<span id="json"></span>|<span id="storage"></span>|<span id="storage2"></span>
  <span id="key"></span>|<span id="boxev"></span>|<span id="mouse"></span>|<span id="result"></span>
  <span id="once"></span>|<span id="interval"></span>|<span id="sse"></span>|<span id="ws"></span>
  <span id="hash"></span>|<span id="pop"></span>|<span id="path"></span>|<span id="itemclick"></span>
</div>
<button id="ops" type="button">ops</button>
<button id="store" type="button">store</button>
<button id="store-remove" type="button">rm</button>
<button id="hash-link" type="button">hash</button>
<button id="path-link" type="button">path</button>
<button id="mouse-btn" type="button">mouse</button>
<form id="f"><input id="name" autocomplete="off"><input id="agree" type="checkbox"><button id="go" type="submit">go</button></form>
<div id="secret">secret</div>
<ul id="items"></ul>
<script type="module" src="/app.js"></script>
</body></html>
`,
  );
  fs.writeFileSync(
    path.join(proj, 'app.bloodscript'),
    `import { twice, tag } from "./lib/util.bloodscript";

let events = "";
let timerHits = 0;
let intervalHits = 0;
let intervalId = 0;
let wsId = 0;

async function onSubmit(e: Event): Promise<void> {
    e.preventDefault();
    const name = dom.getValue("name");
    const res = await fetch("/api/ping");
    const data = JSON.parse(res.text);
    dom.setText("result", name + ":" + jsonNumber(jsonField(data, "pong")) + ":" + twice(3) + ":" + tag + ":" + e.targetId);
}

function onKey(e: Event): void {
    dom.setText("key", e.key + "|" + e.shiftKey + "|" + e.ctrlKey + "|" + e.altKey);
}

function onBoxEvent(e: Event): void {
    dom.setText("boxev", e.checked + "|" + e.targetId + "|" + e.value);
}

function onDown(e: Event): void {
    events += "down:" + e.button + ":";
}
function onUp(e: Event): void {
    dom.setText("mouse", (e.clientX > 0) + "|" + (e.clientY > 0) + "|" + e.targetId + "|" + events);
}

function setStorage(): void {
    localStorageSet("k", "v1");
    sessionStorageSet("s", "s1");
    dom.setText("storage", localStorageGet("k") + "|" + sessionStorageGet("s") + "|" + localStorageGet("miss"));
}
function removeStorage(): void {
    localStorageRemove("k");
    dom.setText("storage2", localStorageGet("k"));
}

function onHash(e: Event): void {
    dom.setText("hash", "changed:" + e.type + ":" + hashGet());
}
function onPop(e: Event): void {
    dom.setText("pop", "pop:" + pathGet());
}
function goHash(): void {
    hashSet("page-2");
}
function goPath(): void {
    pushPath("?p=2");
    dom.setText("path", pathGet());
}

function afterOnce(): void {
    timerHits += 1;
    dom.setText("once", "once:" + timerHits);
}
function everyTick(): void {
    intervalHits += 1;
    dom.setText("interval", "tick:" + intervalHits);
    if (intervalHits >= 3) {
        clearInterval(intervalId);
        dom.setText("interval", "tick:" + intervalHits + ":stopped");
    }
}

function onSse(e: Event): void {
    if (e.type == "message") {
        dom.setText("sse", e.data);
    }
}
function onWs(e: Event): void {
    if (e.type == "open") {
        dom.setText("ws", "open");
        wsSend(wsId, "ping");
    } else if (e.type == "message") {
        const prev = dom.getText("ws");
        dom.setText("ws", prev + "|" + e.data);
        if (e.data == "ping") {
            wsClose(wsId);
        }
    }
}

function onItemClick(e: Event): void {
    dom.setText("itemclick", "clicked:" + e.targetId);
}

function buildList(): void {
    const list = dom.find("#items");
    dom.clear(list);
    let i = 0;
    while (i < 3) {
        const li = dom.create("li");
        li.id = "item-" + i;
        li.text = "row-" + i;
        if (i == 1) {
            li.addClass("mid");
        }
        if (i == 0) {
            li.on("click", onItemClick);
        }
        dom.append(list, li);
        i++;
    }
}

function elementOps(): void {
    const first = dom.find("#item-0");
    first.text = first.text + "!";
    first.setAttr("data-x", "42");
    const hot1 = first.toggleClass("hot");
    const hot2 = first.toggleClass("hot");
    const box = dom.find("#agree");
    box.checked = true;
    const hiddenBefore = dom.find("#secret").hidden;
    dom.find("#secret").hidden = false;
    dom.find("#item-2").remove();
    const input = dom.find("#name");
    input.value = "via-handle";
    dom.setText("elems", first.text + "|" + first.attr("data-x") + "|" + hot1 + "|" + hot2 + "|" + first.hasClass("hot") + "|" + box.checked + "|" + hiddenBefore + "|" + dom.find("#secret").hidden + "|" + dom.findAll("#items li").length + "|" + input.value + "|" + dom.find("#item-1").hasClass("mid"));
    dom.find("#secret").hidden = true;
    box.checked = false;
}

function jsonOps(): void {
    const built = JSON.stringify({ name: "ada", n: 7, ok: true, tags: ["x", "y"], nested: { k: "v" } });
    const back = JSON.parse(built);
    const tags = jsonField(back, "tags");
    dom.setText("json", jsonText(jsonField(back, "name")) + "|" + jsonNumber(jsonField(back, "n")) + "|" + jsonBool(jsonField(back, "ok")) + "|" + jsonLength(tags) + "|" + jsonText(jsonAt(tags, 1)) + "|" + jsonText(jsonField(jsonField(back, "nested"), "k")) + "|" + jsonHas(back, "n") + "|" + jsonHas(back, "nope") + "|" + jsonKeys(back).length + "|" + jsonIsNull(jsonField(back, "missing")) + "|" + jsonLength(jsonField(back, "missing")) + "|" + built);
}

dom.on("ops", "click", elementOps);
dom.on("store", "click", setStorage);
dom.on("store-remove", "click", removeStorage);
dom.on("hash-link", "click", goHash);
dom.on("path-link", "click", goPath);
dom.on("mouse-btn", "mousedown", onDown);
dom.on("mouse-btn", "mouseup", onUp);
dom.on("f", "submit", onSubmit);
dom.on("name", "keydown", onKey);
dom.on("agree", "change", onBoxEvent);

onHashChange(onHash);
onPopState(onPop);

buildList();
jsonOps();
setTimeout(60, afterOnce);
intervalId = setInterval(100, everyTick);
sseOpen("/events", onSse);
wsId = wsOpen("/ws", onWs);
`,
  );

  const dist = path.join(work, 'dist');
  const built = buildWeb({ root: proj, outDir: dist });
  assert.ok(built.files.includes('lib/util.js'));
  assert.ok(!fs.existsSync(path.join(dist, 'app.bloodscript')));

  const wsSockets = new Set<any>();
  const server = http.createServer((req, res) => {
    if (req.url === '/api/ping') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ pong: 7 }));
      return;
    }
    if (req.url === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      setTimeout(() => res.write('data: hello-sse\n\n'), 80);
      req.on('close', () => res.end());
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const rel = url.pathname === '/' ? '/index.html' : url.pathname;
    const file = path.join(dist, rel);
    const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
    if (!file.startsWith(dist + path.sep) || !fs.existsSync(file)) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  // Minimal RFC 6455 echo server for the WebSocket client test.
  server.on('upgrade', (req, socket) => {
    wsSockets.add(socket);
    socket.on('close', () => wsSockets.delete(socket));
    socket.on('error', () => {});
    const key = String(req.headers['sec-websocket-key'] ?? '');
    const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.write(wsFrame('ws-hello'));
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        }
        const maskOff = off;
        if (masked) off += 4;
        if (buf.length < off + len) return;
        const mask = masked ? buf.subarray(maskOff, maskOff + 4) : null;
        const payload = Buffer.from(buf.subarray(off, off + len)).map((b, i) => (mask ? b ^ mask[i % 4] : b));
        buf = buf.subarray(off + len);
        if (opcode === 1) socket.write(wsFrame(payload.toString('utf8')));
        if (opcode === 8) {
          socket.end();
          return;
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;

  let browser: any = null;
  try {
    browser = await playwright!.chromium.launch({ headless: true });
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (e: Error) => errors.push('pageerror: ' + String(e)));
    page.on('console', (m: any) => {
      if (m.type() === 'error') errors.push('console: ' + m.text());
    });
    const text = (sel: string): Promise<string> => page.textContent(sel);
    await page.goto(base + '/');
    await page.waitForFunction(() => document.getElementById('json')!.textContent!.length > 0, null, { timeout: 5000 });

    // JSON round-trip + accessors (object keys are sorted by the object literal codegen)
    assert.equal(
      await text('#json'),
      'ada|7|true|2|y|v|true|false|5|true|0|{"n":7,"name":"ada","nested":{"k":"v"},"ok":true,"tags":["x","y"]}',
    );

    // localStorage / sessionStorage
    await page.click('#store');
    assert.equal(await text('#storage'), 'v1|s1|');
    await page.click('#store-remove');
    assert.equal(await text('#storage2'), '');
    assert.equal(await page.evaluate(() => localStorage.getItem('k')), null);

    // element handles: find/create/append/remove/clear, properties, classes, attrs, value/checked/hidden, el.on
    await page.click('#ops');
    assert.equal(await text('#elems'), 'row-0!|42|true|false|false|true|false|false|2|via-handle|true');
    await page.click('#item-0');
    assert.equal(await text('#itemclick'), 'clicked:item-0');

    // Event objects: key + modifiers (keydown), checked/targetId/value (change), mouse button + coordinates
    await page.focus('#name');
    await page.fill('#name', '');
    await page.type('#name', 'a');
    await page.keyboard.press('Shift+A');
    assert.equal(await text('#key'), 'A|true|false|false');
    await page.check('#agree');
    assert.equal(await text('#boxev'), 'true|agree|on');
    await page.click('#mouse-btn');
    assert.equal(await text('#mouse'), 'true|true|mouse-btn|down:0:');

    // async Event handler (async function onSubmit(e: Event): Promise<void>): preventDefault + await fetch + JSON + modules
    await page.fill('#name', 'ada');
    await page.click('#go');
    await page.waitForFunction(() => document.getElementById('result')!.textContent!.length > 0, null, { timeout: 5000 });
    assert.equal(await text('#result'), 'ada:7:6:ok:f');
    assert.equal(page.url(), base + '/', 'preventDefault must stop the form navigation');

    // timers: setTimeout once + setInterval that clears itself after 3 ticks
    await page.waitForFunction(() => document.getElementById('interval')!.textContent === 'tick:3:stopped', null, { timeout: 5000 });
    assert.equal(await text('#once'), 'once:1');
    assert.equal(await text('#interval'), 'tick:3:stopped');

    // SSE client (EventSource) -> handler receives normalized event with .data
    await page.waitForFunction(() => document.getElementById('sse')!.textContent === 'hello-sse', null, { timeout: 5000 });
    assert.equal(await text('#sse'), 'hello-sse');

    // WebSocket client (relative /ws URL): open event, server message, wsSend echo, wsClose
    await page.waitForFunction(() => {
      const t = document.getElementById('ws')!.textContent!;
      return t.includes('open') && t.includes('ws-hello') && t.includes('ping');
    }, null, { timeout: 5000 });
    assert.match(await text('#ws'), /^open\|/);

    // hash router: hashSet triggers onHashChange with an Event (event.type = hashchange)
    await page.click('#hash-link');
    await page.waitForFunction(() => document.getElementById('hash')!.textContent!.includes('page-2'), null, { timeout: 3000 });
    assert.equal(await text('#hash'), 'changed:hashchange:page-2');

    // history router: pushPath updates the URL without reload; browser Back fires popstate -> onPopState
    await page.click('#path-link');
    assert.equal(await text('#path'), '/?p=2');
    await page.goBack();
    await page.waitForFunction(() => document.getElementById('pop')!.textContent!.length > 0, null, { timeout: 3000 });
    assert.equal(await text('#pop'), 'pop:/');
    assert.deepEqual(errors, [], 'expected no page or console errors');
  } finally {
    if (browser) await browser.close();
    for (const s of wsSockets) {
      try {
        s.destroy();
      } catch {
        // ignore
      }
    }
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(work, { recursive: true, force: true });
  }
});
