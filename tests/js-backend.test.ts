// JavaScript backend tests: no Blood toolchain required.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileAll } from '../src/compiler.ts';
import { EXAMPLE_OUTPUTS, expectedStdout } from './expected.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-js-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runNode(file: string) {
  return spawnSync(process.execPath, [file], { encoding: 'utf8' });
}

for (const name of Object.keys(EXAMPLE_OUTPUTS)) {
  test(`JS backend matches the expected output for ${name}`, () => {
    const src = fs.readFileSync(path.join(ROOT, 'examples', name), 'utf8');
    const js = compileAll(src).js;
    withTempDir((dir) => {
      const file = path.join(dir, name.replace(/\.bs$/, '.mjs'));
      fs.writeFileSync(file, js, 'utf8');
      const res = runNode(file);
      assert.equal(res.status, 0, `stderr:\n${res.stderr}`);
      assert.equal(res.stdout.replace(/\r\n/g, '\n'), expectedStdout(name));
    });
  });
}

test('importing a script module does not run its main; exported functions are callable', () => {
  const src = fs.readFileSync(path.join(ROOT, 'examples', 'fib.bs'), 'utf8');
  const js = compileAll(src).js;
  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'fib.mjs'), js, 'utf8');
    const caller = path.join(dir, 'caller.mjs');
    fs.writeFileSync(
      caller,
      `import { fib, fibIter } from "./fib.mjs";
       import assert from "node:assert/strict";
       assert.equal(fib(10), 55);
       assert.equal(fib(20), 6765);
       assert.equal(fibIter(30), 832040);
       console.log("import ok");
      `,
      'utf8',
    );
    const res = runNode(caller);
    assert.equal(res.status, 0, `stderr:\n${res.stderr}`);
    // Only the caller's line: importing fib.mjs must not replay the fib table.
    assert.equal(res.stdout.replace(/\r\n/g, '\n'), 'import ok\n');
  });
});

test('lib.bs exports the same functions from the JS backend and the WASM backend', () => {
  const src = fs.readFileSync(path.join(ROOT, 'examples', 'lib.bs'), 'utf8');
  const all = compileAll(src);
  assert.deepEqual(
    all.exports.map((e) => e.name),
    ['add', 'fib', 'gcd', 'half', 'hypotenuseSquared', 'isPositive', 'isEven', 'clamp', 'choose'],
  );
  assert.match(all.js, /export \{ fn_add as add, fn_fib as fib,/);
  assert.match(all.wasmBlood, /@export\("bs_fib"\)\npub fn wrap_fib\(p0: i64\) -> i64 \{\n    return fn_fib\(p0\)\n\}/);
  assert.match(all.wasmBlood, /@export\("bs_choose"\)\npub fn wrap_choose\(p0: bool, p1: i64, p2: i64\) -> i64/);
  assert.doesNotMatch(all.blood, /@export/);
});

test('functions that use console.log or non-scalar types are not exported to WASM', () => {
  const all = compileAll(`
    function pure(a: number): number { return a + 1; }
    function noisy(): void { console.log("hi"); }
    function takesArray(xs: number[]): number { return xs.length; }
    function returnsString(): string { return "x"; }
    function pureVoid(): void { }
  `);
  assert.deepEqual(all.exports.map((e) => e.name), ['pure', 'pureVoid']);
  assert.match(all.wasmBlood, /@export\("bs_pure"\)/);
  assert.match(all.wasmBlood, /@export\("bs_pureVoid"\)\npub fn wrap_pureVoid\(\) \{\n    fn_pureVoid\(\)\n\}/);
  assert.doesNotMatch(all.wasmBlood, /@export\("bs_noisy"\)/);
  assert.doesNotMatch(all.wasmBlood, /@export\("bs_takesArray"\)/);
});

test('integer division truncates in the JS backend; float division does not', () => {
  const all = compileAll(`
    function div(a: number, b: number): number { return a / b; }
    console.log(div(7, 2));
    console.log(7.0 / 2.0);
  `);
  assert.match(all.js, /Math\.trunc\(/);
  withTempDir((dir) => {
    const file = path.join(dir, 'div.mjs');
    fs.writeFileSync(file, all.js, 'utf8');
    const res = runNode(file);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.replace(/\r\n/g, '\n'), '3\n3.5\n');
  });
});

test('JS backend escapes templates, strings and dollar signs', () => {
  const all = compileAll('let who = "Ada";\nconsole.log(`he said \\`hi\\` to ${who}, cost $5`);\nconsole.log("quotes \\" and $cash");');
  withTempDir((dir) => {
    const file = path.join(dir, 'esc.mjs');
    fs.writeFileSync(file, all.js, 'utf8');
    const res = runNode(file);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(
      res.stdout.replace(/\r\n/g, '\n'),
      'he said `hi` to Ada, cost $5\nquotes " and $cash\n',
    );
  });
});

test('JS backend keeps value semantics for arrays and objects', () => {
  const all = compileAll(`
    let xs = [1, 2, 3];
    let ys = xs;
    ys.push(4);
    let a = { n: 1 };
    let b = a;
    b.n = 9;
    console.log(xs.length + " " + ys.length + " " + a.n + " " + b.n);
  `);
  assert.match(all.js, /structuredClone\(/);
  withTempDir((dir) => {
    const file = path.join(dir, 'copy.mjs');
    fs.writeFileSync(file, all.js, 'utf8');
    const res = runNode(file);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.replace(/\r\n/g, '\n'), '3 4 1 9\n');
  });
});
