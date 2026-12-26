// End-to-end tests: compile BloodScript examples through Blood and run them,
// build native executables, JavaScript modules and WebAssembly with JS loaders.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXAMPLE_OUTPUTS, expectedStdout } from './expected.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.ts');

function runCli(args: string[], cwd = ROOT) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: process.env });
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-e2e-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

for (const name of Object.keys(EXAMPLE_OUTPUTS)) {
  test(`Blood backend: run ${name}`, () => {
    const res = runCli(['run', path.join('examples', name)]);
    assert.equal(res.status, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
    assert.equal(res.stdout.replace(/\r\n/g, '\n'), expectedStdout(name));
  });
}

test('build a native executable and run it', () => {
  withTempDir((dir) => {
    const out = path.join(dir, 'hello.exe');
    const res = runCli(['build', 'examples/hello.bs', '-o', out]);
    assert.equal(res.status, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
    assert.ok(fs.existsSync(out), 'expected hello.exe to exist');
    const run = spawnSync(out, [], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.replace(/\r\n/g, '\n'), 'Hello, BloodScript!\n');
  });
});

test('build a WebAssembly module', () => {
  withTempDir((dir) => {
    const out = path.join(dir, 'hello.wasm');
    const res = runCli(['build', 'examples/hello.bs', '--target', 'wasm32-unknown', '-o', out]);
    assert.equal(res.status, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
    assert.ok(fs.existsSync(out), 'expected hello.wasm to exist');
    const bytes = fs.readFileSync(out);
    assert.deepEqual([...bytes.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d], 'expected the WASM magic header');
  });
});

test('build a WebAssembly module exporting BloodScript functions and call them from JavaScript', () => {
  withTempDir((dir) => {
    const out = path.join(dir, 'lib.wasm');
    const res = runCli(['build', 'examples/lib.bs', '--target', 'wasm32-unknown', '-o', out]);
    assert.equal(res.status, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
    assert.ok(fs.existsSync(out), 'expected lib.wasm to exist');
    const loader = path.join(dir, 'lib.mjs');
    assert.ok(fs.existsSync(loader), 'expected the lib.mjs loader to be written');
    assert.match(res.stdout, /exporting: add, fib, gcd/);

    const caller = path.join(dir, 'caller.mjs');
    fs.writeFileSync(
      caller,
      `import { add, fib, gcd, half, hypotenuseSquared, isPositive, isEven, clamp, choose } from "./lib.mjs";
       import assert from "node:assert/strict";
       assert.equal(add(2, 3), 5);
       assert.equal(add(-4, 10), 6);
       assert.equal(fib(10), 55);
       assert.equal(fib(15), 610);
       assert.equal(gcd(84, 36), 12);
       assert.equal(half(5), 2.5);
       assert.equal(hypotenuseSquared(3, 4), 25);
       assert.equal(isPositive(3), true);
       assert.equal(isPositive(-3), false);
       assert.equal(isEven(4), true);
       assert.equal(isEven(7), false);
       assert.equal(clamp(15, 0, 10), 10);
       assert.equal(clamp(-5, 0, 10), 0);
       assert.equal(clamp(7, 0, 10), 7);
       assert.equal(choose(true, 10, 20), 10);
       assert.equal(choose(false, 10, 20), 20);
       console.log("wasm interop ok");
      `,
      'utf8',
    );
    const run = spawnSync(process.execPath, [caller], { encoding: 'utf8' });
    assert.equal(run.status, 0, `stderr:\n${run.stderr}\nstdout:\n${run.stdout}`);
    assert.equal(run.stdout.replace(/\r\n/g, '\n'), 'wasm interop ok\n');
  });
});

test('build a JavaScript module and run it with Node', () => {
  withTempDir((dir) => {
    const out = path.join(dir, 'hello.mjs');
    const res = runCli(['build', 'examples/hello.bs', '--target', 'js', '-o', out]);
    assert.equal(res.status, 0, `stderr:\n${res.stderr}\nstdout:\n${res.stdout}`);
    assert.ok(fs.existsSync(out), 'expected hello.mjs to exist');
    const run = spawnSync(process.execPath, [out], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.replace(/\r\n/g, '\n'), 'Hello, BloodScript!\n');
  });
});

test('compile errors exit with code 1 and a file:line:col message', () => {
  withTempDir((dir) => {
    const file = path.join(dir, 'bad.bs');
    fs.writeFileSync(file, 'let x: number = "oops";\n');
    const res = runCli(['run', file]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /bad\.bs:1:17: error: type mismatch/);
  });
});
