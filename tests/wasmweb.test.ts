// WASM web backend tests (Blood compiles the web app to WebAssembly; JS glue bridges the DOM).
// No browser needed: a faithful fake DOM host runs the compiled module in Node.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileWebWasm } from '../src/compiler.ts';
import { CompileError } from '../src/diagnostics.ts';
import { buildWebWasm, WASM_WEB_GLUE } from '../src/webwasm.ts';
import { buildWeb } from '../src/webbuild.ts';
import { startDevServer } from '../src/devserver.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.ts');
const COUNTER = path.join(ROOT, 'examples', 'web', 'counter');
const COUNTER_ENTRY = path.join(COUNTER, 'app.bloodscript');

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-wasmweb-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function wasmErrorsOf(src: string): string[] {
  try {
    compileWebWasm(src);
    return [];
  } catch (e) {
    if (e instanceof CompileError) return e.diagnostics.map((d) => `${d.line}:${d.col}: ${d.message}`);
    throw e;
  }
}

// ---------------------------------------------------------------- fake browser

interface FakeEl {
  textContent: string;
  innerHTML: string;
  value: string;
  checked: boolean;
  classes: Set<string>;
  attrs: Record<string, string>;
  style: Record<string, string>;
  listeners: Record<string, Array<() => void>>;
}

class FakeBrowser {
  els = new Map<string, FakeEl>();
  logs: string[] = [];
  instance: Record<string, any> | null = null;
  memory: WebAssembly.Memory | null = null;
  statePtr = 0;
  dec = new TextDecoder();
  enc = new TextEncoder();

  constructor(init: Record<string, Partial<FakeEl>>) {
    for (const [id, v] of Object.entries(init)) {
      this.els.set(id, {
        textContent: '', innerHTML: '', value: '', checked: false,
        classes: new Set(), attrs: {}, style: {}, listeners: {},
        ...v,
      });
    }
  }

  el(id: string): FakeEl {
    const e = this.els.get(id);
    if (!e) throw new Error(`BloodScript: no element with id "${id}"`);
    return e;
  }

  str(ptr: number, len: number): string {
    return this.dec.decode(new Uint8Array(this.memory!.buffer, ptr >>> 0, len >>> 0));
  }

  writeOut(value: string, ptr: number, len: number): bigint {
    const bytes = this.enc.encode(value);
    const cap = len >>> 0;
    const n = Math.min(bytes.length, cap);
    new Uint8Array(this.memory!.buffer, ptr >>> 0, n).set(bytes.subarray(0, n));
    return BigInt(n);
  }

  env(): Record<string, (...args: any[]) => any> {
    return {
      host_log: (p: number, l: number) => { this.logs.push(this.str(p, l)); },
      host_on: (idp: number, idl: number, evp: number, evl: number, hp: number, hl: number) => {
        const e = this.el(this.str(idp, idl));
        const ev = this.str(evp, evl);
        const handler = this.str(hp, hl);
        (e.listeners[ev] ??= []).push(() => {
          const fn = this.instance![handler];
          if (typeof fn !== 'function') throw new Error(`missing handler export ${handler}`);
          fn(this.statePtr);
        });
      },
      host_set_text: (idp: number, idl: number, tp: number, tl: number) => { this.el(this.str(idp, idl)).textContent = this.str(tp, tl); },
      host_get_text: (idp: number, idl: number, op: number, ol: number) => this.writeOut(this.el(this.str(idp, idl)).textContent, op, ol),
      host_set_html: (idp: number, idl: number, hp: number, hl: number) => {
        const e = this.el(this.str(idp, idl));
        e.innerHTML = this.str(hp, hl);
        e.textContent = e.innerHTML.replace(/<[^>]*>/g, '');
      },
      host_set_value: (idp: number, idl: number, vp: number, vl: number) => { this.el(this.str(idp, idl)).value = this.str(vp, vl); },
      host_get_value: (idp: number, idl: number, op: number, ol: number) => this.writeOut(String(this.el(this.str(idp, idl)).value), op, ol),
      host_set_checked: (idp: number, idl: number, v: number) => { this.el(this.str(idp, idl)).checked = !!v; },
      host_is_checked: (idp: number, idl: number) => (this.el(this.str(idp, idl)).checked ? 1 : 0),
      host_add_class: (idp: number, idl: number, cp: number, cl: number) => { this.el(this.str(idp, idl)).classes.add(this.str(cp, cl)); },
      host_remove_class: (idp: number, idl: number, cp: number, cl: number) => { this.el(this.str(idp, idl)).classes.delete(this.str(cp, cl)); },
      host_toggle_class: (idp: number, idl: number, cp: number, cl: number) => {
        const set = this.el(this.str(idp, idl)).classes;
        const c = this.str(cp, cl);
        if (set.has(c)) { set.delete(c); return 0; }
        set.add(c);
        return 1;
      },
      host_has_class: (idp: number, idl: number, cp: number, cl: number) => (this.el(this.str(idp, idl)).classes.has(this.str(cp, cl)) ? 1 : 0),
      host_set_style: (idp: number, idl: number, pp: number, pl: number, vp: number, vl: number) => {
        this.el(this.str(idp, idl)).style[this.str(pp, pl)] = this.str(vp, vl);
      },
      host_show: (idp: number, idl: number) => { this.el(this.str(idp, idl)).style.display = ''; },
      host_hide: (idp: number, idl: number) => { this.el(this.str(idp, idl)).style.display = 'none'; },
      host_set_attr: (idp: number, idl: number, np: number, nl: number, vp: number, vl: number) => {
        this.el(this.str(idp, idl)).attrs[this.str(np, nl)] = this.str(vp, vl);
      },
      host_get_attr: (idp: number, idl: number, np: number, nl: number, op: number, ol: number) =>
        this.writeOut(this.el(this.str(idp, idl)).attrs[this.str(np, nl)] ?? '', op, ol),
    };
  }

  /** Instantiates the wasm module, allocates the state struct and runs bs_main. */
  boot(wasm: Buffer): void {
    const mod = new WebAssembly.Module(wasm);
    const instance = new WebAssembly.Instance(mod, { env: this.env() });
    const ex = instance.exports as Record<string, any>;
    this.instance = ex;
    this.memory = ex.memory as WebAssembly.Memory;
    if (typeof ex.__wasm_call_ctors === 'function') ex.__wasm_call_ctors();
    this.statePtr = ex.blood_alloc(Number(ex.bs_state_size()), 16) >>> 0;
    assert.notEqual(this.statePtr, 0, 'blood_alloc for the state struct failed');
    ex.bs_main(this.statePtr);
  }

  fire(id: string, event: string): void {
    const listeners = this.el(id).listeners[event] ?? [];
    assert.ok(listeners.length > 0, `no '${event}' listener registered on #${id}`);
    for (const l of listeners) l();
  }
}

// ---------------------------------------------------------------- compile tests

test('WASM web compiler: state struct, host imports, const inlining, handler exports', () => {
  const src = fs.readFileSync(COUNTER_ENTRY, 'utf8');
  const out = compileWebWasm(src);
  assert.match(out.blood, /namespace bs_script/);
  assert.match(out.blood, /extern service Host \{/);
  assert.match(out.blood, /fn set_text\(id: \[u8\], text: \[u8\]\) = "host_set_text"/);
  assert.match(out.blood, /@repr\(C\)\nstruct BsState \{\n    v1_count: i64\n    v2_step: i64\n    v4_stepIndex: i64\n\}/);
  assert.match(out.blood, /priv fn fn_render\(mut st: BsState\) needs \{ bs_script\.Host \} \{/);
  assert.match(out.blood, /priv fn fn_increment\(mut st: BsState\) needs \{ bs_script\.Host \} \{\n    st\.v1_count \+= st\.v2_step\n    fn_render\(mut st\)\n\}/);
  // const array global is inlined at each use
  assert.match(out.blood, /st\.v2_step = \(\[1i64, 5i64, 10i64\]\)\[\(st\.v4_stepIndex\)\.to_u64\(\)\]/);
  // dom.on becomes a host import call naming the exported handler wrapper
  assert.match(out.blood, /Host\.on\("inc", "click", "bs_h_increment"\)/);
  assert.match(out.blood, /@export\("bs_h_increment"\)\npub fn wrap_increment\(mut st: BsState\) needs \{ bs_script\.Host \} \{\n    fn_increment\(mut st\)\n\}/);
  assert.match(out.blood, /@export\("bs_main"\)\npub fn bs_web_main\(mut st: BsState\) needs \{ bs_script\.Host \}/);
  assert.match(out.blood, /@export\("bs_state_size"\)\npub fn bs_web_state_size\(\) -> u64/);
  assert.match(out.blood, /priv fn bsw_get_value\(id: str\) -> str needs \{ bs_script\.Host \}/);
  assert.ok(!out.blood.includes('std.sys.Stdio'));
  assert.deepEqual(out.handlers, ['bs_h_increment', 'bs_h_decrement', 'bs_h_reset', 'bs_h_cycleStep', 'bs_h_updateGreeting', 'bs_h_toggleTheme']);
  assert.equal(out.usesHost, true);
});

test('WASM web compiler: a program without dom calls has no host effects', () => {
  const out = compileWebWasm('let n = 2;\nfunction double(): number { n = n * 2; return n; }\nlet x = double();');
  assert.equal(out.usesHost, false);
  assert.match(out.blood, /priv fn fn_double\(mut st: BsState\) -> i64 \{/);
  assert.doesNotMatch(out.blood, /needs \{ bs_script\.Host \}/);
  assert.match(out.blood, /unused_field|v1_n: i64/);
});

test('WASM web backend restrictions are reported as compile errors', () => {
  const errs1 = wasmErrorsOf('let items: string[] = [];\nconsole.log("x");');
  assert.ok(errs1.some((e) => e.includes("mutable global 'items' of type string[] is not supported on the WASM web backend yet")), errs1.join('\n'));
  const errs2 = wasmErrorsOf('let a = 1;\nconst b = a + 1;');
  assert.ok(errs2.some((e) => e.includes("const global 'b' must be initialized with a constant expression")), errs2.join('\n'));
  const errs3 = wasmErrorsOf('const x = Math.abs(-3);');
  assert.ok(errs3.some((e) => e.includes("const global 'x' must be initialized with a constant expression")), errs3.join('\n'));
  const errs4 = wasmErrorsOf('let name = "World";\nfunction f(): void { name = "x"; }');
  assert.ok(errs4.some((e) => e.includes("mutable global 'name' of type string is not supported")), errs4.join('\n'));
  // scalar mutable globals and const strings/arrays/objects are fine
  const ok = compileWebWasm('let n = 0;\nlet f = 1.5;\nlet flag = true;\nconst label = "hi";\nconst xs: number[] = [1, 2];\nconst obj = { a: 1 };\nfunction go(): void { n += xs[0]; f += 0.5; flag = !flag; console.log(label, obj.a); }\ndom.on("b", "click", go);');
  assert.equal(ok.handlers.length, 1);
  assert.match(ok.blood, /struct BsState \{\n    v1_n: i64\n    v2_f: f64\n    v3_flag: bool\n\}/);
});

// ---------------------------------------------------------------- runtime tests (fake DOM)

test('WASM web runtime: the counter app works through the host bridge', () => {
  const built = buildWebWasm(COUNTER_ENTRY);
  assert.equal(built.ok, true, built.ok ? '' : JSON.stringify(built));
  if (!built.ok) return;
  assert.deepEqual([...built.wasm.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d]);

  const browser = new FakeBrowser({
    count: {}, hint: {}, step: {}, greeting: {}, theme: {}, page: {},
    inc: {}, dec: {}, reset: {}, name: { value: 'World' },
  });
  browser.boot(built.wasm);

  const text = (id: string): string => browser.el(id).textContent;
  // initial render from bs_main
  assert.equal(text('count'), '0');
  assert.equal(text('step'), 'Step: 1');
  assert.equal(text('hint'), 'At zero — use + and − to start counting.');
  assert.equal(text('greeting'), 'Hello, World!');

  browser.fire('inc', 'click');
  browser.fire('inc', 'click');
  assert.equal(text('count'), '2');
  assert.equal(text('hint'), 'Counting by 1: now at 2.');
  assert.equal(browser.el('count').classes.has('positive'), true);
  assert.equal(browser.el('count').classes.has('negative'), false);

  browser.fire('step', 'click');
  assert.equal(text('step'), 'Step: 5');
  browser.fire('inc', 'click');
  assert.equal(text('count'), '7');
  browser.fire('dec', 'click');
  assert.equal(text('count'), '2');

  browser.fire('reset', 'click');
  assert.equal(text('count'), '0');
  assert.equal(browser.el('count').classes.has('positive'), false);
  browser.fire('dec', 'click');
  assert.equal(text('count'), '-5');
  assert.equal(text('hint'), 'Counting by 5: now at -5.');
  assert.equal(browser.el('count').classes.has('negative'), true);

  // step cycles 5 -> 10 -> 1
  browser.fire('step', 'click');
  assert.equal(text('step'), 'Step: 10');
  browser.fire('step', 'click');
  assert.equal(text('step'), 'Step: 1');

  browser.el('name').value = 'Ada';
  browser.fire('name', 'input');
  assert.equal(text('greeting'), 'Hello, Ada!');
  browser.el('name').value = '';
  browser.fire('name', 'input');
  assert.equal(text('greeting'), 'Hello, stranger!');

  browser.fire('theme', 'click');
  assert.equal(browser.el('page').classes.has('dark'), true);
  assert.equal(text('theme'), 'Switch to light mode');
  browser.fire('theme', 'click');
  assert.equal(browser.el('page').classes.has('dark'), false);
  assert.equal(text('theme'), 'Toggle dark mode');
  assert.deepEqual(browser.logs, []);
});

test('WASM web runtime: every dom.* operation and console.log work through the host bridge', async () => {
  await withTempDir((dir) => {
    const entry = path.join(dir, 'app.bloodscript');
    fs.writeFileSync(
      entry,
      `let clicks = 0;

function onGo(): void {
    clicks += 1;
    console.log("clicks", clicks);
    dom.setHtml("box", "<b>bold</b>");
    dom.setValue("field", "filled");
    dom.setChecked("check", true);
    dom.setAttr("out", "data-kind", "done");
    dom.addClass("out", "hot");
    const wasHot = dom.toggleClass("out", "hot");
    dom.setStyle("out", "color", "red");
    dom.hide("out");
    dom.show("out");
    const summary = \`\${clicks} \${wasHot} \${dom.hasClass("out", "hot")} \${dom.isChecked("check")} \${dom.getAttr("out", "data-kind")} \${dom.getValue("field")} \${dom.getText("box")} \${Math.max(clicks, 3)} \${"hello".indexOf("ll")}\`;
    dom.setText("result", summary);
    dom.setText("boxtext", dom.getText("box"));
}

dom.on("go", "click", onGo);
console.log("ready", Math.abs(-4), parseInt("12"));`,
      'utf8',
    );
    const built = buildWebWasm(entry);
    assert.equal(built.ok, true, built.ok ? '' : JSON.stringify(built));
    if (!built.ok) return;
    const browser = new FakeBrowser({ out: {}, box: {}, field: {}, check: {}, result: {}, boxtext: {}, go: {} });
    browser.boot(built.wasm);
    assert.deepEqual(browser.logs, ['ready 4 12']);
    browser.fire('go', 'click');
    assert.equal(browser.el('result').textContent, '1 false false true done filled bold 3 2');
    assert.equal(browser.el('boxtext').textContent, 'bold');
    browser.fire('go', 'click');
    assert.equal(browser.el('result').textContent, '2 false false true done filled bold 3 2');
    assert.equal(browser.el('box').innerHTML, '<b>bold</b>');
    assert.equal(browser.el('field').value, 'filled');
    assert.equal(browser.el('check').checked, true);
    assert.equal(browser.el('out').attrs['data-kind'], 'done');
    assert.equal(browser.el('out').style.color, 'red');
    assert.equal(browser.el('out').style.display, '');
    assert.equal(browser.el('out').classes.has('hot'), false);
    assert.deepEqual(browser.logs, ['ready 4 12', 'clicks 1', 'clicks 2']);
  });
});

// ---------------------------------------------------------------- build, dev server, CLI

test('buildWeb with the wasm backend writes app.wasm + JS glue + assets', async () => {
  await withTempDir((dir) => {
    const out = path.join(dir, 'dist');
    const result = buildWeb({ root: COUNTER, outDir: out, backend: 'wasm' });
    assert.deepEqual(result.files, ['app.js', 'app.wasm', 'index.html', 'style.css']);
    const wasm = fs.readFileSync(path.join(out, 'app.wasm'));
    assert.deepEqual([...wasm.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d]);
    const glue = fs.readFileSync(path.join(out, 'app.js'), 'utf8');
    assert.equal(glue, WASM_WEB_GLUE);
    assert.match(glue, /WebAssembly\.instantiate\(bytes, \{ env: __env \}\)/);
    assert.match(glue, /__exports\.bs_main\(__state\)/);
    const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
    assert.match(html, /<script type="module" src="\/app\.js"><\/script>/);
    assert.doesNotMatch(html, /__bloodscript\/events/);
    assert.ok(!fs.existsSync(path.join(out, 'app.bloodscript')));
  });
});

test('dev server (wasm backend): serves glue and compiled wasm, reports errors, recompiles on fix', async () => {
  await withTempDir(async (dir) => {
    fs.writeFileSync(path.join(dir, 'index.html'), '<html><body><div id="x">hi</div></body></html>');
    fs.writeFileSync(path.join(dir, 'app.bloodscript'), 'dom.setText("x", "ok");\n');
    const server = await startDevServer({ root: dir, port: 0, backend: 'wasm' });
    try {
      const js = await fetch(server.url + '/app.js');
      assert.equal(js.status, 200);
      assert.match(js.headers.get('content-type') ?? '', /text\/javascript/);
      assert.match(await js.text(), /__boot/);

      const wasm = await fetch(server.url + '/app.wasm');
      assert.equal(wasm.status, 200);
      assert.match(wasm.headers.get('content-type') ?? '', /application\/wasm/);
      const bytes = Buffer.from(await wasm.arrayBuffer());
      assert.deepEqual([...bytes.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d]);

      // unsupported construct on the wasm backend -> HTTP 500 with the diagnostic
      fs.writeFileSync(path.join(dir, 'app.bloodscript'), 'let items: string[] = [];\n');
      const bad = await fetch(server.url + '/app.wasm');
      assert.equal(bad.status, 500);
      const body = await bad.text();
      assert.match(body, /app\.bloodscript:1:\d+: error: mutable global 'items' of type string\[\] is not supported on the WASM web backend yet/);

      // fix it -> recompiled
      fs.writeFileSync(path.join(dir, 'app.bloodscript'), 'dom.setText("x", "fixed");\n');
      const fixed = await fetch(server.url + '/app.wasm');
      assert.equal(fixed.status, 200);
      assert.deepEqual([...Buffer.from(await fixed.arrayBuffer()).subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d]);
    } finally {
      await server.close();
    }
  });
});

test('CLI: bloodscript web build --backend wasm', async () => {
  await withTempDir((dir) => {
    const out = path.join(dir, 'site');
    const res = spawnSync(process.execPath, [CLI, 'web', 'build', COUNTER, '--backend', 'wasm', '-o', out], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stdout, /wasm backend/);
    assert.ok(fs.existsSync(path.join(out, 'app.wasm')));
    assert.ok(fs.existsSync(path.join(out, 'app.js')));
    assert.ok(fs.existsSync(path.join(out, 'index.html')));
    assert.ok(fs.existsSync(path.join(out, 'style.css')));
  });
});
