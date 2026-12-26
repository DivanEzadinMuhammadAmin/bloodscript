// Phase 13 tests: closures/arrows, stdlib breadth, switch/do-while/try-catch, optional types,
// Map/Set, JSON everywhere, module bundling and backend-specific limits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileAll, compileAllFile, compileWeb, compileWebWasm } from '../src/compiler.ts';
import { CompileError } from '../src/diagnostics.ts';
import { bloodSpawn } from '../src/toolchain.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.ts');

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-p13-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function norm(s: string): string {
  return s.replace(/\r\n/g, '\n');
}

function errorMessagesOf(src: string): string[] {
  try {
    compileAll(src);
    return [];
  } catch (e) {
    if (e instanceof CompileError) return e.diagnostics.map((d) => d.message);
    throw e;
  }
}

function hasError(src: string, fragment: string): void {
  const msgs = errorMessagesOf(src);
  assert.ok(msgs.some((m) => m.includes(fragment)), `expected error containing ${JSON.stringify(fragment)}, got:\n${msgs.join('\n') || '(none)'}`);
}

const DEMO = `
function classify(n: number): string {
  switch (n) {
    case 0: return "zero";
    case 1: return "one";
    case 2: return "two";
    default: return "many";
  }
}
function sumDo(n: number): number {
  let i = 0;
  let s = 0;
  do {
    i += 1;
    s += i;
  } while (i < n);
  return s;
}
function mayFail(n: number): number {
  if (n < 0) { throw "neg " + n; }
  return n * 2;
}
function viaHelper(n: number): number {
  return mayFail(n) + 1;
}
function caught(n: number): string {
  try {
    let v = viaHelper(n);
    return "ok " + v;
  } catch (e) {
    return "caught " + e;
  }
}
function deadTry(): string {
  let x = 1;
  try {
    x += 2;
  } catch (e) {
    x = 99;
  }
  return "x=" + x;
}
function nameMaybe(flag: boolean): string? {
  if (flag) { return "blood"; }
  return null;
}
function greet(name: string?): string {
  if (name == null) { return "nobody"; } else { return "hi " + name; }
}
function pickNum(flag: boolean): number? {
  let x: number? = flag ? 5 : null;
  return x;
}
function narrowed(x: number?): number {
  if (x == null) { return -1; } else { return x + 1; }
}
function optChain(a: boolean, b: boolean): string {
  let x: string? = a ? "A" : null;
  let y: string? = b ? "B" : null;
  let z = x ?? y ?? "none";
  let flags = (x == null) + ":" + (y != null);
  return z + "|" + flags + "|" + (pickNum(a) ?? -1);
}
function optArrays(): string {
  let ys: number?[] = [1, null, 3];
  ys.push(4);
  ys.unshift(null);
  let a = ys[0] ?? -1;
  let mapped = ys.map((v) => v ?? 0);
  return a + "|" + mapped.join(",");
}
function empties(): string {
  let xs: number[] = [];
  let p = xs.pop();
  let s = xs.shift();
  let f = xs.find((v) => v > 0);
  return (p ?? -1) + "|" + (s ?? -2) + "|" + (f ?? -3);
}
function arrNums(): string {
  let xs: number[] = [3, 1, 2];
  xs.push(4);
  let p = xs.pop();
  let sh = xs.shift();
  xs.unshift(9);
  let sl = xs.slice(1, 3);
  let cc = xs.concat([7, 8]);
  xs.reverse();
  let out = "";
  out += xs.join(",") + "|" + (p ?? -1) + "|" + (sh ?? -1) + "|" + sl.join(",") + "|" + cc.join(",");
  out += "|" + xs.indexOf(1) + "|" + xs.includes(9) + "|" + xs.includes(42);
  return out;
}
function pipeline(): string {
  let nums: number[] = [5, 1, 4, 2, 3, 6];
  let evens = nums.filter((x) => x % 2 == 0);
  let doubled = evens.map((x) => x * 10);
  let total = doubled.reduce((acc, x) => acc + x, 0);
  let sorted = nums.slice(0);
  sorted.sort((a, b) => a - b);
  let desc = nums.slice(0);
  desc.sort((a, b) => b - a);
  let words: string[] = ["pear", "apple", "fig"];
  words.sort();
  let blocks = nums.map((x) => {
    if (x > 4) { return x * 100; }
    return x;
  });
  let flags = "";
  flags += nums.some((x) => x > 5);
  flags += ":" + nums.every((x) => x > 0);
  flags += ":" + nums.some((x) => x > 99);
  flags += ":" + nums.every((x) => x > 2);
  let found = nums.find((x) => x > 3) ?? -1;
  let missing = nums.find((x) => x > 99) ?? -2;
  let idx = nums.findIndex((x) => x == 4);
  let idx2 = nums.findIndex((x) => x == 99);
  let out = "";
  out += evens.join(",") + "|" + doubled.join(",") + "|" + total + "|" + sorted.join(",") + "|" + desc.join(",");
  out += "|" + words.join("|") + "|" + blocks.join(",") + "|" + flags;
  out += "|" + found + "|" + missing + "|" + idx + "|" + idx2;
  return out;
}
function mapSet(): string {
  let m: Map<string, number> = mapNew();
  m.set("b", 2);
  m.set("a", 1);
  m.set("c", 3);
  let before = m.size;
  let had = m.has("a");
  let got = m.get("b") ?? -1;
  let missing = m.get("z") ?? -2;
  m.delete("b");
  let keys = m.keys().join(",");
  let vals = m.values().join(",");
  let copy = m;
  copy.set("d", 4);
  m.set("a", 10);
  let s: Set<string> = setNew();
  s.add("beta");
  s.add("alpha");
  s.add("beta");
  let ssize = s.size;
  let shas = s.has("alpha");
  let sdel = s.delete("beta");
  let sdel2 = s.delete("zeta");
  s.add("gamma");
  let svals = s.values().join(",");
  let out = "";
  out += before + "|" + had + "|" + got + "|" + missing + "|" + keys + "|" + vals;
  out += "|" + m.size + "|" + copy.size + "|" + (m.get("a") ?? 0) + "|" + (copy.get("a") ?? 0);
  out += "|" + ssize + "|" + shas + "|" + sdel + ":" + sdel2 + "|" + svals;
  return out;
}
function jsonStuff(): string {
  let j = JSON.parse("{\\"b\\":[1,2.5,true,null,\\"s\\"],\\"a\\":-7}");
  let out = "";
  out += jsonKeys(j).join(",") + "|" + jsonHas(j, "b") + "|" + jsonHas(j, "z") + "|" + jsonLength(j) + "|" + jsonNumber(jsonField(j, "a"));
  let arr = jsonField(j, "b");
  out += "|" + jsonNumber(jsonAt(arr, 0)) + "|" + jsonText(jsonAt(arr, 4)) + "|" + jsonBool(jsonAt(arr, 2)) + "|" + jsonIsNull(jsonAt(arr, 3));
  let built = { name: "x", tags: ["a", "b"], count: 3, ok: true, score: 2.5 };
  let text = JSON.stringify(built);
  out += "|" + text;
  out += "|" + JSON.stringify(JSON.parse(text));
  out += "|" + JSON.stringify([1, 2, 3]) + "|" + JSON.stringify("hi") + "|" + JSON.stringify(true) + "|" + JSON.stringify(3.5) + "|" + JSON.stringify(2.0);
  let round = JSON.parse("{\\"z\\":1,\\"a\\":{\\"y\\":2,\\"x\\":3}}");
  out += "|" + JSON.stringify(round);
  return out;
}
function extras(): string {
  let out = "";
  out += "  Hi There  ".trim() + "|" + "  Hi  ".trimStart() + "|" + "  Hi  ".trimEnd();
  out += "|" + "AbC".toUpperCase() + "|" + "AbC".toLowerCase();
  out += "|" + "abcdef".slice(1, 4) + "|" + "abcdef".slice(-3) + "|" + "abcdef".slice(2);
  out += "|" + "abc".charAt(1) + "|" + "abc".charAt(9) + "|" + "xy".repeat(3) + "|" + "x".repeat(0);
  out += "|" + "7".padStart(3, "0") + "|" + "7".padEnd(3, ".") + "|" + "hello".padStart(3, "0");
  return out;
}
function mathStuff(): string {
  let out = "";
  out += Math.pow(2.0, 10.0) + "|" + Math.trunc(-2.7) + "|" + Math.sin(0.0) + "|" + Math.cos(0.0) + "|" + Math.tan(0.0);
  let r1 = Math.random();
  let r2 = Math.random();
  out += "|" + (r1 >= 0.0 && r1 < 1.0) + "|" + (r2 >= 0.0 && r2 < 1.0);
  let t = nowMs();
  out += "|" + (t > 1000000000000) + "|" + dateText(0) + "|" + dateText(1700000000000);
  return out;
}
console.log(classify(0), classify(1), classify(2), classify(7));
console.log(sumDo(5));
console.log(caught(4), caught(-3), deadTry());
console.log(greet("x"), greet(null), greet(nameMaybe(true)), nameMaybe(false) ?? "fallback");
console.log(narrowed(4), narrowed(null), optChain(false, true), optChain(false, false));
console.log(optArrays());
console.log(empties());
console.log(arrNums());
console.log(pipeline());
console.log(mapSet());
console.log(jsonStuff());
console.log(extras());
console.log(mathStuff());
`;

const DEMO_EXPECTED =
  [
    'zero one two many',
    '15',
    'ok 9 caught neg -3 x=3',
    'hi x nobody hi blood fallback',
    '5 -1 B|true:true|-1 none|true:false|-1',
    '-1|0,1,0,3,4',
    '-1|-2|-3',
    '2,1,9|4|3|1,2|9,1,2,7,8|1|true|false',
    '4,2,6|40,20,60|120|1,2,3,4,5,6|6,5,4,3,2,1|apple|fig|pear|500,1,4,2,3,600|true:true:false:false|5|-2|2|-1',
    '3|true|2|-2|a,c|1,3|2|3|10|1|2|true|true:false|alpha,gamma',
    'a,b|true|false|2|-7|1|s|true|true|{"count":3,"name":"x","ok":true,"score":2.5,"tags":["a","b"]}|{"count":3,"name":"x","ok":true,"score":2.5,"tags":["a","b"]}|[1,2,3]|"hi"|true|3.5|2|{"a":{"x":3,"y":2},"z":1}',
    'Hi There|Hi  |  Hi|ABC|abc|bcd|def|cdef|b||xyxyxy||007|7..|hello',
    '1024|-2|0|1|0|true|true|true|1970-01-01 00:00:00|2023-11-14 22:13:20',
  ].join('\n') + '\n';

test('Phase 13 language features produce identical output on Blood and JS backends', () => {
  withTempDir((dir) => {
    const all = compileAll(DEMO);
    fs.writeFileSync(path.join(dir, 'main.blood'), all.blood, 'utf8');
    fs.writeFileSync(
      path.join(dir, 'package.blood'),
      'Package {\n    name: "bs_app"\n    src: "."\n    entry: "bs_script.main"\n}\n',
      'utf8',
    );
    const exe = path.join(dir, process.platform === 'win32' ? 'app.exe' : 'app');
    const build = bloodSpawn(['build', 'bs_script.main', '-o', exe], dir);
    assert.equal(build.status, 0, `blood build failed:\n${build.stdout}${build.stderr}`);
    const bloodRun = spawnSync(exe, [], { encoding: 'utf8' });
    assert.equal(bloodRun.status, 0, bloodRun.stderr);
    fs.writeFileSync(path.join(dir, 'demo.mjs'), all.js, 'utf8');
    const jsRun = spawnSync(process.execPath, [path.join(dir, 'demo.mjs')], { encoding: 'utf8' });
    assert.equal(jsRun.status, 0, jsRun.stderr);
    assert.equal(norm(bloodRun.stdout), DEMO_EXPECTED, 'Blood backend output');
    assert.equal(norm(jsRun.stdout), norm(bloodRun.stdout), 'JS backend must match Blood output');
  });
});

test('stored closures and function values work on the JS backend; Blood rejects them with a clear hint', () => {
  const src = `
function makeAdder(base: number): (x: number) => number {
  let add = (x: number) => base + x;
  return add;
}
function apply(f: (x: number) => number, v: number): number {
  return f(v);
}
let add2 = (a: number, b: number) => a + b;
let describe = (n: number) => {
  if (n > 0) { return "pos"; }
  return "neg";
};
let ten = makeAdder(10);
console.log(add2(2, 3), ten(5), apply((x) => x * 10, 4), apply(ten, 7), describe(1), describe(-2));
let counter = 0;
let bump = () => { counter = counter + 1; return counter; };
console.log(bump(), bump());
`;
  const js = compileWeb(src).js;
  withTempDir((dir) => {
    const file = path.join(dir, 'closures.mjs');
    fs.writeFileSync(file, js, 'utf8');
    const run = spawnSync(process.execPath, [file], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(norm(run.stdout), '5 15 40 17 pos neg\n1 2\n');
  });
  try {
    compileAll(src);
    assert.fail('expected Blood codegen to reject stored closures');
  } catch (e) {
    assert.ok(e instanceof CompileError, 'expected CompileError');
    const msgs = e.diagnostics.map((d) => d.message).join('\n');
    assert.match(msgs, /not supported on the Blood backend yet/);
    assert.match(msgs, /--backend js/);
  }
});

test('native module bundling: imports resolve across files on the Blood backend', () => {
  withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, 'sub'));
    fs.writeFileSync(
      path.join(dir, 'lib.bs'),
      `const factor = 3;
function triple(n: number): number { return n * 3; }
function tag(s: string): string { return "[" + s + "]"; }
`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'sub', 'util.bloodscript'),
      `import { triple } from "../lib.bs";
function wrap(s: string): string { return s + "=" + triple(2); }
`,
      'utf8',
    );
    const entry = path.join(dir, 'entry.bs');
    fs.writeFileSync(
      entry,
      `import { triple, tag, factor } from "./lib.bs";
import { wrap } from "./sub/util.bloodscript";
function entryFn(n: number): number { return triple(n) + 1; }
console.log(tag("q"), triple(4), wrap("y"), factor, entryFn(2));
`,
      'utf8',
    );
    const all = compileAllFile(entry);
    assert.deepEqual(
      all.exports.map((e) => e.name),
      ['entryFn'],
      'only unprefixed entry functions are exported to WASM',
    );
    assert.match(all.blood, /fn___mod1_triple/);
    assert.match(all.blood, /fn___mod2_wrap/);
    assert.match(all.blood, /v\d+___mod1_factor/);
    const run = spawnSync(process.execPath, [CLI, 'run', entry], { encoding: 'utf8', cwd: ROOT });
    assert.equal(run.status, 0, `stderr:\n${run.stderr}\nstdout:\n${run.stdout}`);
    assert.equal(norm(run.stdout), '[q] 12 y=6 3 7\n');
    const chk = spawnSync(process.execPath, [CLI, 'check', entry], { encoding: 'utf8', cwd: ROOT });
    assert.equal(chk.status, 0, chk.stderr);
  });
});

test('module bundler reports missing exports, duplicates, cycles, nested imports and missing files', () => {
  withTempDir((dir) => {
    const write = (name: string, text: string): string => {
      const p = path.join(dir, name);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, text, 'utf8');
      return p;
    };
    write('lib.bs', 'function triple(n: number): number { return n * 3; }\n');
    const expectErr = (file: string, fragment: string): void => {
      try {
        compileAllFile(file);
        assert.fail(`expected ${file} to fail`);
      } catch (e) {
        assert.ok(e instanceof CompileError, 'expected CompileError');
        const msgs = e.diagnostics.map((d) => d.message).join('\n');
        assert.ok(msgs.includes(fragment), `expected ${JSON.stringify(fragment)} in:\n${msgs}`);
      }
    };
    expectErr(write('missing.bs', 'import { nope } from "./lib.bs";\n'), "has no export named 'nope'");
    expectErr(write('dup.bs', 'import { triple } from "./lib.bs";\nimport { triple as triple } from "./lib.bs";\n'), "'triple' is already declared in this module");
    expectErr(write('nested.bs', 'function f(): void { import { triple } from "./lib.bs"; triple(1); }\n'), 'imports are only allowed at the top level of a module');
    expectErr(write('missingfile.bs', 'import { x } from "./zz.bs";\n'), "module not found: './zz.bs'");
    write('a.bs', 'import { b } from "./b.bs";\nconsole.log(b());\n');
    write('b.bs', 'import { a } from "./a.bs";\nfunction b(): string { return "b"; }\n');
    expectErr(path.join(dir, 'a.bs'), 'import cycle: a.bs -> b.bs -> a.bs');
    expectErr(write('ext.bs', 'import { triple } from "./lib";\n'), 'must end with .bloodscript or .bs');
    expectErr(write('abs.bs', 'import { triple } from "lib.bs";\n'), "cannot resolve package import 'lib.bs'");
  });
});

test('WASM web backend rejects Phase 13 features with a --backend js hint', () => {
  const cases: [string, string][] = [
    ['function f(): void { let xs: number[] = [1]; xs.push(2); let p = xs.pop(); }', "'pop' array callbacks/methods are not supported by the WASM web backend"],
    ['function f(n: number): string { switch (n) { case 1: return "a"; default: return "b"; } }', "'switch' is not supported by the WASM web backend"],
    ['function f(): void { let i = 0; do { i += 1; } while (i < 2); }', "'do...while' is not supported by the WASM web backend"],
    ['function f(): void { throw "x"; }', "'throw' is not supported by the WASM web backend"],
    ['function f(): void { try { throw "x"; } catch (e) { console.log(e); } }', "'try/catch' is not supported by the WASM web backend"],
    ['function f(n: number?): number { return n ?? 0; }', 'is not supported by the WASM web backend'],
    ["function f(): void { let xs = [1, 2]; let ys = xs.map((x) => x * 2); }", "'map' array callbacks/methods are not supported by the WASM web backend"],
    ['function f(): void { let m: Map<string, number> = mapNew(); }', 'Map/Set values are not supported by the WASM web backend'],
    ['function f(): void { console.log(Math.random() > 0.5); }', "'Math.random' is not supported by the WASM web backend"],
    ['function f(): void { console.log(nowMs() > 0); }', "'nowMs' is not supported by the WASM web backend"],
    ['function f(): void { let j = JSON.parse("{}"); }', "'JSON.parse' is not supported by the WASM web backend"],
  ];
  for (const [src, fragment] of cases) {
    try {
      compileWebWasm(src);
      assert.fail(`expected rejection for ${src}`);
    } catch (e) {
      assert.ok(e instanceof CompileError, 'expected CompileError');
      const msgs = e.diagnostics.map((d) => d.message);
      assert.ok(msgs.some((m) => m.includes(fragment)), `expected ${JSON.stringify(fragment)} in:\n${msgs.join('\n')}`);
      assert.ok(msgs.some((m) => m.includes('--backend js')), `expected a --backend js hint in:\n${msgs.join('\n')}`);
    }
  }
  try {
    compileWebWasm('import { x } from "./lib.bs";\nx();\n');
    assert.fail('expected import rejection');
  } catch (e) {
    assert.ok(e instanceof CompileError, 'expected CompileError');
    const msg = e.diagnostics[0].message;
    assert.match(msg, /imports are not supported by the WASM web backend yet/);
    assert.match(msg, /--backend js/);
  }
});

test('Phase 13 type errors and limits are reported clearly', () => {
  hasError('let x: number? = "a";', 'type mismatch');
  hasError('let x: number? = 1; let y = x + 1;', "operator '+' cannot be applied to number? and number");
  hasError('let x: number? = null; let y = x ?? "a";', "operator '??' right side must be number, got string");
  hasError('let x: number? = 1; if (x != null) { x = 2; }', "cannot assign to 'x' inside a narrowed branch");
  hasError('let x: number? = 1; if (x == null) { } else { x = 2; }', "cannot assign to 'x' inside a narrowed branch");
  hasError('let m: Map<number, number> = mapNew();', 'Map keys must be string');
  hasError('let s: Set<number> = setNew();', 'Set elements must be string');
  hasError('let m: Map<string, number> = mapNew(); m.get(1);', "argument 1 of 'get' must be string, got number");
  hasError('let m: Map<string, number> = mapNew(); let n: number = m.get("a");', 'type mismatch');
  hasError('let s: Set<string> = setNew(); s.add(1);', "argument 1 of 'add' must be string, got number");
  hasError('let xs = [1, 2]; xs.nope();', "arrays have no method 'nope'");
  hasError('let xs = [[1]]; xs.sort();', "'sort' without a comparator only supports arrays of number, float, string or boolean");
  hasError('let xs = [1, 2]; let ys = xs.map((v) => { console.log(v); });', "'map' callback must return a value");
  hasError('let xs = [1, 2]; xs.forEach((v) => v * 2);', 'arrow function must return void, got number');
  hasError('let xs: number[] = [1]; xs.push(null);', 'cannot push a value of type null onto an array of number');
  hasError('let xs: number?[] = [1, null]; xs.push("a");', 'cannot push a value of type string onto an array of number?');
  hasError('let xs = [1, "a"];', 'array elements must all have the same type');
  hasError('let xs = [null];', 'cannot infer the array element type from null');
  hasError('let x: number? = 1; let y: number = x;', 'type mismatch');
  hasError('let x: number? = 1; console.log(x);', 'console.log cannot print a value of type number?');
  hasError('let x = null;', "cannot infer the type of 'x' from null");
  hasError('switch (true) { default: break; default: break; }', "duplicate 'default' in switch");
  hasError('let x = 1; switch (x) { case "a": break; }', 'case value must be number, got string');
  hasError('break;', "'break' outside of a loop or switch");
  hasError('continue;', "'continue' outside of a loop");
  hasError('while (true) { switch (1) { default: continue; } }', "'continue' cannot cross a switch case to reach an outer loop yet");
  hasError('try { } catch (e) { let n: number = e; }', 'type mismatch');
  hasError('throw 5;', "'throw' needs a string message, got number");
  hasError('nowMs(1);', "'nowMs' expects 0 arguments, got 1");
  hasError('dateText("x");', "argument 1 of 'dateText' must be number, got string");
  hasError('jsonKeys(1);', "argument 1 of 'jsonKeys' must be Json, got number");
  hasError('Math.pow(2.0);', "'Math.pow' expects 2 arguments, got 1");
  hasError('"x".padStart(3);', "'padStart' expects 2 arguments (length, pad string), got 1");
  hasError('let x: number = 1; x[0] = 1;', 'cannot index a value of type number');
  hasError('let x: number? = 1; if (x != null) { x[0] = 1; }', "cannot modify 'x' inside a narrowed branch");
  hasError('let xs: number[] = [1]; if (xs != null) { xs.push(2); }', "operator '!=' cannot compare number[] and null");
  hasError('function f(): void { }\nlet g = f;', "function 'f' cannot be used as a value");
});
