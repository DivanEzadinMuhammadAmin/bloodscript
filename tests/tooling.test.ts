// Phase 14 tooling tests: formatter, linter, test runner, doc generator, scaffolding,
// local package manager, and the VS Code editor extension files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { formatSource } from '../src/formatter.ts';
import { lex } from '../src/lexer.ts';
import { lintSource } from '../src/linter.ts';
import { collectDocs, generateDocs, renderMarkdown } from '../src/docgen.ts';
import { compileAll, compileAllFile, compileServerFile, compileTestFile, compileWeb, compileWebProject } from '../src/compiler.ts';
import { CompileError } from '../src/diagnostics.ts';
import { buildWeb } from '../src/webbuild.ts';
import { createProject } from '../src/scaffold.ts';
import { readManifest } from '../src/pkg.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.ts');

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-tooling-'));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(args: string[], cwd = ROOT) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8', env: process.env });
}

function norm(s: string): string {
  return s.replace(/\r\n/g, '\n');
}

function sigTokens(src: string): string {
  return lex(src)
    .filter((t) => t.kind !== 'eof')
    .map((t) => `${t.kind}:${t.value}`)
    .join('|');
}

const MESSY = `// demo file
let   x:number=1+2*3
const name:string?=null

/** Adds two numbers. */
function add(a:number,b:number):number{return a+b;} // trailing
if(x>5){console.log("big",name ?? "none");}else{console.log(\`small \${x}\`)}
let xs:number?[]=[1,null,3];
let m:Map<string, number> = mapNew();m.set("a",1);
for(let i=0;i<3;i++){x+=i}
let pick=(x>2)?x:0;
function pickFn(a:number,b:number):number{return a>b?a:b}
try{throw "boom";}catch(e){console.log(e);}
switch(x){case 1:console.log("one");break;default:break;}
do{x-=1;}while(x>0);
`;

const FORMATTED = `// demo file
let x: number = 1 + 2 * 3
const name: string? = null

/** Adds two numbers. */
function add(a: number, b: number): number {
    return a + b;
} // trailing
if (x > 5) {
    console.log("big", name ?? "none");
} else {
    console.log(\`small \${x}\`)
}
let xs: number?[] = [1, null, 3];
let m: Map<string, number> = mapNew();
m.set("a", 1);
for (let i = 0; i < 3; i++) {
    x += i
}
let pick = (x > 2) ? x : 0;
function pickFn(a: number, b: number): number {
    return a > b ? a : b
}
try {
    throw "boom";
} catch (e) {
    console.log(e);
}
switch (x) {
    case 1: console.log("one");
    break;
    default: break;
}
do {
    x -= 1;
} while (x > 0);
`;

test('formatter: canonical spacing, indentation, comments, strings and idempotence', () => {
  const out = formatSource(MESSY);
  assert.equal(out, FORMATTED);
  assert.equal(formatSource(out), out, 'formatter must be idempotent');
  assert.equal(sigTokens(out), sigTokens(MESSY), 'formatting must not change the token stream');
  assert.ok(out.includes('// demo file'));
  assert.ok(out.includes('/** Adds two numbers. */'));
  assert.ok(out.includes('} // trailing'));
  assert.ok(out.includes('`small ${x}`'));
});

test('formatter: all example programs are idempotent and token-preserving', () => {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'dist' || ent.name === 'node_modules') continue;
        walk(p);
      } else if (/\.(bs|bloodscript)$/i.test(ent.name)) files.push(p);
    }
  };
  walk(path.join(ROOT, 'examples'));
  assert.ok(files.length >= 10, `expected example sources, found ${files.length}`);
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const out = formatSource(src);
    assert.equal(formatSource(out), out, `not idempotent: ${path.relative(ROOT, file)}`);
    assert.equal(sigTokens(out), sigTokens(src), `tokens changed: ${path.relative(ROOT, file)}`);
  }
});

test('formatter CLI: --check, --stdout and in-place formatting', () => {
  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'a.bs'), MESSY, 'utf8');
    fs.writeFileSync(path.join(dir, 'b.bs'), 'function ok(): number {\n    return 1;\n}\nconsole.log(ok());\n', 'utf8');
    const check1 = runCli(['fmt', '--check', '.'], dir);
    assert.equal(check1.status, 1, check1.stdout + check1.stderr);
    assert.match(norm(check1.stdout), /would reformat a\.bs/);
    assert.match(norm(check1.stdout), /fmt: 1 file\(s\) would be reformatted/);
    // --stdout prints without modifying
    const stdoutRun = runCli(['fmt', '--stdout', 'a.bs'], dir);
    assert.equal(stdoutRun.status, 0, stdoutRun.stderr);
    assert.equal(norm(stdoutRun.stdout), FORMATTED);
    assert.equal(fs.readFileSync(path.join(dir, 'a.bs'), 'utf8'), MESSY, '--stdout must not write');
    // in-place write
    const writeRun = runCli(['fmt', '.'], dir);
    assert.equal(writeRun.status, 0, writeRun.stderr);
    assert.match(norm(writeRun.stdout), /formatted a\.bs/);
    assert.match(norm(writeRun.stdout), /fmt: 1 formatted, 1 unchanged/);
    assert.equal(norm(fs.readFileSync(path.join(dir, 'a.bs'), 'utf8')), FORMATTED);
    const check2 = runCli(['fmt', '--check', '.'], dir);
    assert.equal(check2.status, 0, check2.stdout + check2.stderr);
    assert.match(norm(check2.stdout), /fmt: all 2 file\(s\) formatted/);
    // syntax error is reported with file:line:col
    fs.writeFileSync(path.join(dir, 'bad.bs'), 'let x = "unterminated\n', 'utf8');
    const bad = runCli(['fmt', '--stdout', 'bad.bs'], dir);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /bad\.bs:1:\d+: error:/);
  });
});

test('linter: unused variables/imports, unreachable code, scopes and CLI', () => {
  const lint = (src: string) => lintSource(src).map((d) => `${d.line}:${d.rule}:${d.message}`);
  assert.deepEqual(
    lint(`function f(): number {\n  let a = 1;\n  let b = 2;\n  let _c = 3;\n  let d = 0;\n  d = a + 1;\n  return d;\n}\nf();`),
    ["3:unused-variable:unused variable 'b'"],
  );
  assert.deepEqual(
    lint(`import { add } from "./lib.bs";\nimport { mul as m } from "./lib.bs";\nfunction f(): number { return add(1, 2); }\nf();`),
    ["2:unused-import:unused import 'm'"],
  );
  assert.deepEqual(
    lint(`function f(): number {\n  return 1;\n  let x = 2;\n}\nf();`),
    ['3:unreachable-code:unreachable code'],
  );
  assert.deepEqual(
    lint(`function f(x: number): void {\n  if (x > 0) { return; } else { throw "no"; }\n  console.log("dead");\n}`),
    ['3:unreachable-code:unreachable code'],
  );
  // arrow parameters and loop variables are not reported; unused body locals are
  assert.deepEqual(
    lint(`function f(): void {\n  const xs = [1, 2];\n  xs.forEach((v) => { console.log("hi"); });\n  let unused = 5;\n}\nf();`),
    ["4:unused-variable:unused variable 'unused'"],
  );
  // assigned-but-never-read is still unused
  assert.deepEqual(lint(`function f(): number { let z = 0; z = 1; return 2; }\nf();`), ["1:unused-variable:unused variable 'z'"]);

  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'clean.bs'), 'function f(): number { let x = 1; return x; }\nconsole.log(f());\n', 'utf8');
    const clean = runCli(['lint', '.'], dir);
    assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    assert.match(norm(clean.stdout), /lint: 1 file\(s\) clean/);

    fs.writeFileSync(path.join(dir, 'issues.bs'), 'function f(): void {\n  let unused = 1;\n  return;\n  console.log("dead");\n}\nf();\n', 'utf8');
    const bad = runCli(['lint', '.'], dir);
    assert.equal(bad.status, 1);
    assert.match(norm(bad.stdout), /issues\.bs:2:3: warning: unused variable 'unused' \[unused-variable\]/);
    assert.match(norm(bad.stdout), /issues\.bs:4:3: warning: unreachable code \[unreachable-code\]/);
    assert.match(norm(bad.stdout), /lint: 2 problem\(s\) in 1 file\(s\)/);

    fs.writeFileSync(path.join(dir, 'broken.bs'), 'function f(: void {}\n', 'utf8');
    const broken = runCli(['lint', 'broken.bs'], dir);
    assert.equal(broken.status, 1);
    assert.match(broken.stderr, /broken\.bs:1:\d+: error:/);
  });
});

test('test runner: test/assert/assertEq pass on Blood and JS with identical output', () => {
  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'lib.bs'), 'function triple(n: number): number { return n * 3; }\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'math.test.bs'),
      `import { triple } from "./lib.bs";

function testTriple(): void {
  assertEq(triple(4), 12, "triple");
}
function testStrings(): void {
  assertEq("a" + "b", "ab", "concat");
  assert("blood".startsWith("b"), "starts with b");
}
function testNumbers(): void {
  assertEq(Math.pow(2.0, 3.0), 8.0, "pow");
  assertEq(true, true, "bool");
  assertEq(7, 7, "int");
}
function testCatch(): void {
  let hit = false;
  try {
    assertEq(1, 2, "inner");
  } catch (e) {
    hit = e == "assertEq failed: inner (got 1, expected 2)";
  }
  assert(hit, "caught assertion message");
}

test("triple", testTriple);
test("strings", testStrings);
test("numbers", testNumbers);
test("catch", testCatch);
`,
      'utf8',
    );
    const expected = ['ok 1 - triple', 'ok 2 - strings', 'ok 3 - numbers', 'ok 4 - catch', '1..4', '# tests 4', '# pass 4', '# fail 0', ''].join('\n');
    const jsRun = runCli(['test', 'math.test.bs', '--backend', 'js'], dir);
    assert.equal(jsRun.status, 0, jsRun.stdout + jsRun.stderr);
    assert.equal(norm(jsRun.stdout), `# math.test.bs\n${expected}# total: 1 file, 4 tests, 4 passed, 0 failed\n`);
    const bloodRun = runCli(['test', 'math.test.bs'], dir);
    assert.equal(bloodRun.status, 0, bloodRun.stdout + bloodRun.stderr);
    assert.equal(norm(bloodRun.stdout), norm(jsRun.stdout), 'Blood test output must match JS output');
    // --filter selects matching test names only
    const filtered = runCli(['test', 'math.test.bs', '--backend', 'js', '--filter', 'string'], dir);
    assert.equal(filtered.status, 0, filtered.stdout + filtered.stderr);
    assert.match(norm(filtered.stdout), /ok 1 - strings/);
    assert.match(norm(filtered.stdout), /# tests 1/);
    assert.doesNotMatch(norm(filtered.stdout), /ok 2 -/);
  });
});

test('test runner: failures exit non-zero and report thrown messages on both backends', () => {
  withTempDir((dir) => {
    fs.writeFileSync(
      path.join(dir, 'fail.test.bs'),
      `function testOk(): void { assert(true, "fine"); }
function testThrow(): void { throw "explicit failure"; }
function testAssert(): void { assert(false, "nope"); }
function testEq(): void { assertEq(1, 2, "one is two"); }
test("ok", testOk);
test("throw", testThrow);
test("assert", testAssert);
test("eq", testEq);
`,
      'utf8',
    );
    const expectedBody = [
      'ok 1 - ok',
      'not ok 2 - throw: explicit failure',
      'not ok 3 - assert: assertion failed: nope',
      'not ok 4 - eq: assertEq failed: one is two (got 1, expected 2)',
      '1..4',
      '# tests 4',
      '# pass 1',
      '# fail 3',
      '',
    ].join('\n');
    const jsRun = runCli(['test', 'fail.test.bs', '--backend', 'js'], dir);
    assert.equal(jsRun.status, 1);
    assert.equal(norm(jsRun.stdout), `# fail.test.bs\n${expectedBody}# total: 1 file, 4 tests, 1 passed, 3 failed\n`);
    const bloodRun = runCli(['test', 'fail.test.bs'], dir);
    assert.equal(bloodRun.status, 1, bloodRun.stdout + bloodRun.stderr);
    assert.equal(norm(bloodRun.stdout), norm(jsRun.stdout), 'Blood failure test output must match JS output');
  });
});

test('test runner: test built-ins are rejected outside test mode and type-checked', () => {
  const errs = (src: string): string[] => {
    try {
      compileAll(src);
      return [];
    } catch (e) {
      if (e instanceof CompileError) return e.diagnostics.map((d) => d.message);
      throw e;
    }
  };
  assert.ok(errs('function f(): void {}\ntest("x", f);\n').some((m) => m.includes("'test' is only available in test mode")));
  assert.ok(errs('assert(true, "x");').some((m) => m.includes("'assert' is only available in test mode")));
  withTempDir((dir) => {
    const write = (name: string, src: string): string => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, src, 'utf8');
      return p;
    };
    const expectErr = (name: string, src: string, fragment: string): void => {
      try {
        compileTestFile(write(name, src), { backend: 'js' });
        assert.fail(`expected ${name} to fail`);
      } catch (e) {
        assert.ok(e instanceof CompileError, 'expected CompileError');
        const msgs = e.diagnostics.map((d) => d.message).join('\n');
        assert.ok(msgs.includes(fragment), `expected ${JSON.stringify(fragment)} in:\n${msgs}`);
      }
    };
    expectErr('a.test.bs', 'function f(x: number): void {}\ntest("x", f);\n', "test handler 'f' must take no parameters and return void");
    expectErr('b.test.bs', 'function f(): void { assert(1, "x"); }\ntest("x", f);\n', "argument 1 of 'assert' must be boolean, got number");
    expectErr('c.test.bs', 'function f(): void { assertEq(1, "a", "m"); }\ntest("x", f);\n', "argument 2 of 'assertEq' must be number, got string");
    expectErr('d.test.bs', 'test("x", nope);\n', "unknown test handler function 'nope'");
  });
});

test('doc generator: doc comments, signatures, constants and CLI file output', () => {
  const src = `/// Adds two numbers.
function add(a: number, b: number): number { return a + b; }

/**
 * Greets someone.
 * Uses a template string.
 */
function greet(name: string?): string {
    return "hi " + (name ?? "nobody");
}

function noDoc(xs: Map<string, number?>): number[] { return []; }

/// The answer.
const answer: number = 42;
const undoc = "x";
`;
  const items = collectDocs(src);
  assert.deepEqual(
    items.map((i) => i.signature),
    [
      'function add(a: number, b: number): number',
      'function greet(name: string?): string',
      'function noDoc(xs: Map<string, number?>): number[]',
      'const answer: number',
      'const undoc',
    ],
  );
  assert.equal(items[0].doc, 'Adds two numbers.');
  assert.equal(items[1].doc, 'Greets someone.\nUses a template string.');
  assert.equal(items[2].doc, undefined);
  assert.equal(items[3].doc, 'The answer.');
  const md = renderMarkdown('api.bs', items);
  assert.match(md, /^# BloodScript API: api\.bs/);
  assert.match(md, /### `function add\(a: number, b: number\): number`/);
  assert.match(md, /Greets someone\.\nUses a template string\./);
  assert.match(md, /## Constants/);
  assert.match(md, /### `const answer: number`/);
  const multi = generateDocs([
    { label: 'a.bs', source: 'function a(): void {}\n' },
    { label: 'b.bs', source: '/** Doc for b. */\nfunction b(): string { return "b"; }\n' },
  ]);
  assert.match(multi, /# BloodScript API: a\.bs[\s\S]*---[\s\S]*# BloodScript API: b\.bs/);

  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'lib.bs'), src, 'utf8');
    const out = runCli(['doc', 'lib.bs'], dir);
    assert.equal(out.status, 0, out.stderr);
    assert.match(norm(out.stdout), /### `function greet\(name: string\?\): string`/);
    const fileOut = path.join(dir, 'docs', 'api.md');
    const written = runCli(['doc', 'lib.bs', '-o', fileOut], dir);
    assert.equal(written.status, 0, written.stderr);
    assert.match(written.stdout, /ok: wrote .*api\.md \(1 file\)/);
    assert.equal(norm(fs.readFileSync(fileOut, 'utf8')).replace(/\r\n/g, '\n'), norm(out.stdout));
  });
});

test('scaffolding: script, web, server and package templates create valid projects', () => {
  withTempDir((dir) => {
    // script via CLI
    const scriptRun = runCli(['new', 'hello', '--template', 'script'], dir);
    assert.equal(scriptRun.status, 0, scriptRun.stdout + scriptRun.stderr);
    assert.match(scriptRun.stdout, /ok: created hello \(script\)/);
    assert.match(scriptRun.stdout, /next: bloodscript run hello[\\/]main\.bs/);
    const scriptEntry = path.join(dir, 'hello', 'main.bs');
    assert.ok(fs.existsSync(scriptEntry));
    const scriptAll = compileAllFile(scriptEntry);
    assert.match(scriptAll.blood, /fn_greeting/);
    assert.ok(scriptAll.blood.includes('"BloodScript"'));
    // refuse non-empty directory
    const again = runCli(['new', 'hello'], dir);
    assert.equal(again.status, 1);
    assert.match(again.stderr, /not empty/);

    // web
    const web = createProject(path.join(dir, 'site'), 'web');
    assert.deepEqual(web.files.sort(), ['README.md', 'app.bloodscript', 'index.html', 'style.css']);
    const appSrc = fs.readFileSync(path.join(dir, 'site', 'app.bloodscript'), 'utf8');
    const webCompiled = compileWeb(appSrc);
    assert.ok(webCompiled.js.includes('addEventListener'));
    const built = buildWeb({ root: path.join(dir, 'site'), outDir: path.join(dir, 'site-dist'), backend: 'js' });
    assert.ok(built.files.includes('app.js'));
    assert.ok(built.files.includes('index.html'));

    // server
    const server = createProject(path.join(dir, 'srv'), 'server');
    assert.ok(server.files.includes('server.bloodscript'));
    const serverOut = compileServerFile(path.join(dir, 'srv', 'server.bloodscript'));
    assert.equal(serverOut.routes.length, 3);
    assert.equal(serverOut.port, '8080i64');

    // package
    const pkgRun = runCli(['new', 'mylib', '--template', 'package'], dir);
    assert.equal(pkgRun.status, 0, pkgRun.stdout + pkgRun.stderr);
    const manifest = readManifest(path.join(dir, 'mylib', 'bloodscript.json'));
    assert.equal(manifest.name, 'mylib');
    assert.equal(manifest.entry, 'index.bs');
    const testFile = path.join(dir, 'mylib', 'index.test.bs');
    const compiledTest = compileTestFile(testFile, { backend: 'js' });
    assert.equal(compiledTest.tests, 1);
    const testRun = runCli(['test'], path.join(dir, 'mylib'));
    assert.equal(testRun.status, 0, testRun.stdout + testRun.stderr);
    assert.match(norm(testRun.stdout), /ok 1 - greet/);

    const badTemplate = runCli(['new', 'x', '--template', 'nope'], dir);
    assert.equal(badTemplate.status, 1);
    assert.match(badTemplate.stderr, /unknown template 'nope'/);
  });
});

test('local packages: pkg init/add/list/remove and bare imports on native Blood builds', () => {
  withTempDir((dir) => {
    // library package with a manifest entry and a submodule
    const libDir = path.join(dir, 'greetlib');
    fs.mkdirSync(path.join(libDir, 'util'), { recursive: true });
    fs.writeFileSync(
      path.join(libDir, 'bloodscript.json'),
      JSON.stringify({ name: 'greetlib', version: '0.1.0', entry: 'src/main.bs', deps: {} }, null, 2) + '\n',
      'utf8',
    );
    fs.mkdirSync(path.join(libDir, 'src'));
    fs.writeFileSync(path.join(libDir, 'src', 'main.bs'), 'function greet(who: string): string { return "Hello, " + who + "!"; }\n', 'utf8');
    fs.writeFileSync(path.join(libDir, 'util', 'shout.bs'), 'function shout(s: string): string { return s + "!"; }\n', 'utf8');

    const appDir = path.join(dir, 'app');
    fs.mkdirSync(appDir);
    const init = runCli(['pkg', 'init', 'myapp'], appDir);
    assert.equal(init.status, 0, init.stdout + init.stderr);
    assert.match(init.stdout, /ok: wrote bloodscript\.json \(myapp\)/);
    const add = runCli(['pkg', 'add', 'greetlib', '../greetlib'], appDir);
    assert.equal(add.status, 0, add.stdout + add.stderr);
    assert.match(add.stdout, /ok: added greetlib -> \.\.\/greetlib/);
    const manifest = readManifest(path.join(appDir, 'bloodscript.json'));
    assert.deepEqual(manifest.deps, { greetlib: '../greetlib' });
    const list = runCli(['pkg', 'list'], appDir);
    assert.equal(list.status, 0);
    assert.equal(norm(list.stdout), 'greetlib -> ../greetlib\n');

    const entry = path.join(appDir, 'main.bs');
    fs.writeFileSync(
      entry,
      'import { greet } from "greetlib";\nimport { shout } from "greetlib/util/shout.bs";\nconsole.log(shout(greet("world")));\n',
      'utf8',
    );
    const all = compileAllFile(entry);
    assert.match(all.blood, /__mod1_greet/);
    assert.match(all.blood, /__mod2_shout/);
    const run = runCli(['run', entry], appDir);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(norm(run.stdout), 'Hello, world!!\n');

    // unknown package error
    fs.writeFileSync(path.join(appDir, 'bad.bs'), 'import { x } from "nope";\nconsole.log(x);\n', 'utf8');
    const bad = runCli(['check', 'bad.bs'], appDir);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /unknown package 'nope' in import 'nope'/);
    assert.match(bad.stderr, /bloodscript pkg add nope <path>/);

    // package path escaping is rejected
    fs.writeFileSync(path.join(appDir, 'escape.bs'), 'import { x } from "greetlib/../secret.bs";\n', 'utf8');
    const esc = runCli(['check', 'escape.bs'], appDir);
    assert.equal(esc.status, 1);
    assert.match(esc.stderr, /escapes package 'greetlib'/);

    // web projects keep relative imports and explain bare specifiers
    const webEntry = path.join(appDir, 'webapp.bs');
    fs.writeFileSync(webEntry, 'import { greet } from "greetlib";\nconsole.log(greet("x"));\n', 'utf8');
    try {
      compileWebProject(webEntry);
      assert.fail('expected web bare import to fail');
    } catch (e) {
      assert.ok(e instanceof CompileError);
      assert.ok(e.diagnostics.some((d) => d.message.includes('must be relative') && d.message.includes('native Blood builds')));
    }

    const rm = runCli(['pkg', 'remove', 'greetlib'], appDir);
    assert.equal(rm.status, 0, rm.stdout + rm.stderr);
    assert.match(rm.stdout, /ok: removed greetlib/);
    const list2 = runCli(['pkg', 'list'], appDir);
    assert.equal(norm(list2.stdout), 'no dependencies\n');
  });
});

test('editor extension: VS Code grammar, configuration and snippets are valid', () => {
  const base = path.join(ROOT, 'editors', 'vscode');
  const pkg = JSON.parse(fs.readFileSync(path.join(base, 'package.json'), 'utf8'));
  const langs = pkg.contributes.languages;
  assert.equal(langs.length, 2);
  const bsLang = langs.find((l: { id: string }) => l.id === 'bloodscript');
  const bhtmlLang = langs.find((l: { id: string }) => l.id === 'bhtml');
  assert.ok(bsLang && bhtmlLang, 'expected bloodscript and bhtml languages');
  assert.deepEqual(bsLang.extensions, ['.bs', '.bloodscript']);
  assert.deepEqual(bhtmlLang.extensions, ['.bhtml']);
  assert.ok(fs.existsSync(path.join(base, bsLang.configuration)));
  assert.ok(fs.existsSync(path.join(base, bhtmlLang.configuration)));
  assert.ok(pkg.activationEvents.includes('onLanguage:bloodscript') && pkg.activationEvents.includes('onLanguage:bhtml'));
  assert.ok(pkg.contributes.snippets.some((s: { language: string }) => s.language === 'bhtml'), 'expected snippets for bhtml');
  const grammarPath = path.join(base, pkg.contributes.grammars[0].path);
  assert.ok(fs.existsSync(grammarPath));
  const grammar = JSON.parse(fs.readFileSync(grammarPath, 'utf8'));
  assert.equal(grammar.scopeName, 'source.bloodscript');
  const bhtmlGrammarDef = pkg.contributes.grammars.find((g: { language: string }) => g.language === 'bhtml');
  assert.ok(bhtmlGrammarDef, 'expected a bhtml grammar contribution');
  assert.equal(bhtmlGrammarDef.scopeName, 'text.html.bhtml');
  const bhtmlGrammar = JSON.parse(fs.readFileSync(path.join(base, bhtmlGrammarDef.path), 'utf8'));
  assert.equal(bhtmlGrammar.scopeName, 'text.html.bhtml');
  assert.ok(bhtmlGrammar.patterns.some((p: { include?: string }) => p.include === 'text.html.basic'), 'bhtml grammar should embed the HTML grammar');
  const bhtmlBlocks = bhtmlGrammar.repository['bhtml-blocks'].patterns;
  assert.equal(bhtmlBlocks.length, 2, 'expected <?blood> block and <?blood= echo rules');
  assert.ok(bhtmlBlocks.every((p: { patterns: { include?: string }[] }) => p.patterns.some((x) => x.include === 'source.bloodscript')));
  const bhtmlConfig = JSON.parse(fs.readFileSync(path.join(base, bhtmlLang.configuration), 'utf8'));
  assert.deepEqual(bhtmlConfig.comments.lineComment, '//');
  assert.ok(Array.isArray(bhtmlConfig.autoClosingPairs) && bhtmlConfig.autoClosingPairs.length >= 5);
  assert.ok(grammar.patterns.length >= 8);
  for (const include of ['#comments', '#strings', '#keywords', '#functions', '#numbers']) {
    assert.ok(grammar.patterns.some((p: { include?: string }) => p.include === include), `missing ${include}`);
  }
  const kw = grammar.repository.keywords.patterns.map((p: { match: string }) => p.match).join('|');
  for (const word of ['switch', 'do', 'try', 'catch', 'throw', 'let', 'function', 'Map', 'Set', 'Json', 'number', 'string']) {
    assert.ok(kw.includes(word), `keyword grammar missing ${word}`);
  }
  const strings = grammar.repository.strings.patterns;
  assert.ok(strings.length >= 3, 'expected single, double and template string rules');
  assert.ok(strings.some((p: { begin: string }) => p.begin === '`'), 'expected a template literal rule');
  const config = JSON.parse(fs.readFileSync(path.join(base, bsLang.configuration), 'utf8'));
  assert.deepEqual(config.comments.lineComment, '//');
  assert.deepEqual(config.comments.blockComment, ['/*', '*/']);
  assert.ok(Array.isArray(config.autoClosingPairs) && config.autoClosingPairs.length >= 5);
  const snippets = JSON.parse(fs.readFileSync(path.join(base, pkg.contributes.snippets[0].path), 'utf8'));
  for (const key of ['Function', 'Test handler + registration', 'Try / catch', 'Server route']) {
    assert.ok(snippets[key] && typeof snippets[key].prefix === 'string' && Array.isArray(snippets[key].body), `missing snippet ${key}`);
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'editors', 'README.md')));

  // Brand assets (core redesign): master mark, horizontal light/dark logos, tile, core-derived 16px file
  // icons, icon theme, 128x128 extension PNG, social preview and original source drafts.
  const master = fs.readFileSync(path.join(ROOT, 'assets', 'icon.svg'), 'utf8');
  assert.ok(master.length < 1500, `master icon should be small/clean, got ${master.length} bytes`);
  assert.equal((master.match(/<metadata|c2pa/gi) ?? []).length, 0, 'master icon must not embed metadata');
  assert.ok(master.includes('viewBox="0 0 128 128"'));
  assert.ok(master.includes('#E5243F') && master.includes('#8E0B21'), 'master icon should use the new core gradient');
  assert.ok(master.includes('<mask') && master.includes('id="mcore"'), 'master icon should be the new core mark');
  for (const [name, textFill] of [['logo-light.svg', '#17131A'], ['logo-dark.svg', '#F6F1F2']] as const) {
    const logo = fs.readFileSync(path.join(ROOT, 'assets', name), 'utf8');
    assert.ok(logo.length < 8000, `${name} should be clean, got ${logo.length} bytes`);
    assert.equal((logo.match(/<metadata|c2pa/gi) ?? []).length, 0, `${name} must not embed metadata`);
    assert.ok(logo.includes('viewBox="0 0 527 128"'), `${name} should be the horizontal wordmark`);
    assert.ok(logo.includes('#E5243F') && logo.includes('#8E0B21'), `${name} should use the drop gradient`);
    assert.ok(logo.includes(textFill), `${name} should use text fill ${textFill}`);
  }
  for (const name of ['braces.svg', 'prompt.svg']) {
    const alt = fs.readFileSync(path.join(ROOT, 'assets', 'alternates', name), 'utf8');
    assert.ok(alt.length < 1500 && alt.includes('viewBox="0 0 128 128"') && alt.includes('#E5243F'), `alternate ${name} should be clean`);
    assert.equal((alt.match(/<metadata|c2pa/gi) ?? []).length, 0);
  }
  for (const rel of [
    'newlogos/bloodscript-core.svg', 'newlogos/bloodscript-braces.svg', 'newlogos/bloodscript-prompt.svg',
    'newlogos/bloodscript-logo-dark.svg', 'newlogos/bloodscript-logo-light.svg',
    'source/old/bloodscript-v2-cutout.svg', 'source/old/bloodscript-v2.svg',
    'README.md',
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, 'assets', rel)), `missing brand source asset ${rel}`);
  }
  const social = fs.readFileSync(path.join(ROOT, 'assets', 'social-preview.png'));
  assert.deepEqual([...social.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'social preview must be a PNG');
  assert.equal(social.readUInt32BE(16), 1280, 'social preview width');
  assert.equal(social.readUInt32BE(20), 640, 'social preview height');
  const tile = fs.readFileSync(path.join(ROOT, 'assets', 'icon-tile.svg'), 'utf8');
  assert.ok(tile.includes('rx="26"') && tile.includes('#FFFFFF') && tile.includes('#E5243F') && tile.includes('viewBox="0 0 128 128"'));
  assert.equal(pkg.icon, './icon.png');
  const iconPng = fs.readFileSync(path.join(base, 'icon.png'));
  assert.deepEqual([...iconPng.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'extension icon must be a PNG');
  assert.equal(iconPng.readUInt32BE(16), 128, 'extension icon width');
  assert.equal(iconPng.readUInt32BE(20), 128, 'extension icon height');
  const themes = pkg.contributes.iconThemes;
  assert.ok(Array.isArray(themes) && themes.length === 1, 'expected one contributed file icon theme');
  assert.equal(themes[0].id, 'bloodscript-icons');
  const theme = JSON.parse(fs.readFileSync(path.join(base, themes[0].path), 'utf8'));
  assert.equal(theme.iconDefinitions.bloodscript.iconPath, './icons/bloodscript-file.svg');
  assert.equal(theme.fileExtensions.bs, 'bloodscript');
  assert.equal(theme.fileExtensions.bloodscript, 'bloodscript');
  assert.equal(theme.fileExtensions.bhtml, 'bloodscript');
  // The theme is the full built-in Seti icon set plus BloodScript: other file icons must survive.
  assert.equal(theme.file, '_default');
  assert.ok(theme.iconDefinitions._default, 'Seti default file icon should be kept');
  assert.ok(Object.keys(theme.iconDefinitions).length >= 380, 'expected full Seti iconDefinitions');
  assert.ok(Object.keys(theme.fileExtensions).length >= 240, 'expected full Seti fileExtensions');
  assert.ok(Object.keys(theme.fileNames).length >= 90, 'expected Seti fileNames mappings');
  assert.equal(theme.languageIds.javascript, '_javascript', 'expected Seti languageIds mappings');
  assert.equal(theme.fileExtensions.bsl, '_bsl', 'sample Seti extension mapping should be intact');
  // Light themes use the `light` association overrides, so .bs/.bloodscript must be listed there too.
  assert.equal(theme.light.fileExtensions.bs, 'bloodscript');
  assert.equal(theme.light.fileExtensions.bloodscript, 'bloodscript');
  assert.equal(theme.light.fileExtensions.bhtml, 'bloodscript');
  assert.equal(theme.light.fileExtensions.bsl, '_bsl_light');
  assert.equal(theme.fonts[0].id, 'seti');
  assert.equal(theme.fonts[0].src[0].path, './icons/seti.woff');
  const setiFont = path.resolve(base, path.dirname(themes[0].path), theme.fonts[0].src[0].path);
  assert.ok(fs.existsSync(setiFont) && fs.statSync(setiFont).size > 30000, 'missing bundled Seti icon font');
  const notices = fs.readFileSync(path.join(base, 'ThirdPartyNotices.txt'), 'utf8');
  assert.ok(notices.includes('Seti UI') && notices.includes('Permission is hereby granted'), 'Seti MIT notice must ship with the theme');
  const fileIconPath = path.resolve(base, path.dirname(themes[0].path), theme.iconDefinitions.bloodscript.iconPath);
  assert.ok(fs.existsSync(fileIconPath), `missing file icon ${fileIconPath}`);
  const fileIcon = fs.readFileSync(fileIconPath, 'utf8');
  assert.ok(fileIcon.length < 1100, `file icon should be small, got ${fileIcon.length} bytes`);
  assert.ok(fileIcon.includes('viewBox="0 0 16 16"'));
  assert.ok(fileIcon.includes('fill-rule="evenodd"'));
  assert.ok(fileIcon.includes('#E5243F') && fileIcon.includes('#8E0B21'), 'file icon should be the core-design gradient (braces + inner drop)');
  assert.equal((fileIcon.match(/<metadata|c2pa/gi) ?? []).length, 0);
  for (const [name, stop] of [['bloodscript-file-light.svg', '#A4132A'], ['bloodscript-file-dark.svg', '#FF6B78']] as const) {
    const variant = fs.readFileSync(path.join(base, 'icons', name), 'utf8');
    assert.ok(variant.includes(stop), `${name} should use ${stop}`);
    assert.ok(variant.includes('viewBox="0 0 16 16"') && variant.includes('fill-rule="evenodd"') && variant.includes('#E5243F'));
    assert.equal((variant.match(/<metadata|c2pa/gi) ?? []).length, 0);
  }
  const readmeText = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(readmeText.includes('assets/logo-light.svg') && readmeText.includes('assets/logo-dark.svg'), 'README should show the horizontal light/dark logos');
  assert.ok(readmeText.includes('prefers-color-scheme: dark'), 'README logo should switch with the color scheme');
  assert.ok(fs.readFileSync(path.join(ROOT, 'editors', 'README.md'), 'utf8').includes('bloodscript-icon-theme.json'));
});

// ---- Syntax highlighting: TextMate (test tokenizer), Prism, highlight.js, Shiki docs, Linguist kit ----

interface TmRule {
  name?: string;
  match?: string;
  begin?: string;
  end?: string;
  include?: string;
  captures?: Record<string, { name?: string }>;
  patterns?: TmRule[];
}

interface TmGrammar {
  name: string;
  scopeName: string;
  fileTypes: string[];
  patterns: TmRule[];
  repository: Record<string, { patterns: TmRule[] }>;
}

interface ScopeToken {
  start: number;
  end: number;
  scopes: string[];
}

function flattenTm(patterns: TmRule[], grammar: TmGrammar): TmRule[] {
  const out: TmRule[] = [];
  for (const p of patterns) {
    if (p.include === '$self') {
      out.push(...flattenTm(grammar.patterns, grammar));
    } else if (p.include && p.include.startsWith('#')) {
      const group = grammar.repository[p.include.slice(1)];
      assert.ok(group, `unknown TextMate include ${p.include}`);
      out.push(...flattenTm(group.patterns, grammar));
    } else if (p.match || p.begin) {
      out.push(p);
    }
  }
  return out;
}

function tmSearch(src: string, text: string, from: number): RegExpExecArray | null {
  const re = new RegExp(src, 'gmd');
  re.lastIndex = from;
  const m = re.exec(text);
  return m && m[0].length > 0 ? m : null;
}

function tmScanRegion(
  text: string,
  rules: TmRule[],
  grammar: TmGrammar,
  endSrc: string | null,
  regionName: string,
  from: number,
): { tokens: ScopeToken[]; next: number } {
  const tokens: ScopeToken[] = [];
  const push = (start: number, end: number, scopes: string[]): void => {
    if (end > start && scopes.length > 0) tokens.push({ start, end, scopes });
  };
  let i = from;
  while (i < text.length) {
    let best:
      | { end: true; index: number; match: RegExpExecArray }
      | { end: false; index: number; rule: TmRule; match: RegExpExecArray }
      | null = null;
    if (endSrc !== null) {
      const em = tmSearch(endSrc, text, i);
      if (em) best = { end: true, index: em.index, match: em };
    }
    for (const rule of rules) {
      const found = tmSearch((rule.match ?? rule.begin) as string, text, i);
      if (!found) continue;
      if (best === null || found.index < best.index) best = { end: false, index: found.index, rule, match: found };
    }
    if (best === null) break;
    if (best.end) {
      push(best.index, best.index + best.match[0].length, regionName ? [regionName] : []);
      return { tokens, next: best.index + best.match[0].length };
    }
    const rule = best.rule;
    const m = best.match;
    const start = best.index;
    const end = start + m[0].length;
    const base = rule.name ? [rule.name] : [];
    if (rule.match) {
      if (rule.captures) {
        const indices: [number, number][] = (m as unknown as { indices: [number, number][] }).indices;
        const parts = Object.entries(rule.captures)
          .map(([k, v]) => ({ at: Number(k), name: v.name ?? '' }))
          .filter(({ at }) => m[at] !== undefined && indices[at] !== undefined && indices[at][1] > indices[at][0])
          .map(({ at, name }) => ({ start: indices[at][0], end: indices[at][1], name }))
          .sort((a, b) => a.start - b.start);
        let cursor = start;
        for (const part of parts) {
          if (part.start > cursor) push(cursor, part.start, base);
          push(part.start, part.end, part.name ? [...base, part.name] : base);
          cursor = part.end;
        }
        if (cursor < end) push(cursor, end, base);
      } else {
        push(start, end, base);
      }
      i = end;
      continue;
    }
    // begin ... end region (strings, templates, comments, embedded expressions):
    // the whole region (including plain inner text) carries the rule scope, and nested
    // patterns add their own scopes inside it.
    const inner = flattenTm(rule.patterns ?? [], grammar);
    const child = tmScanRegion(text, inner, grammar, rule.end as string, rule.name ?? '', end);
    push(start, child.next, base);
    tokens.push(...child.tokens);
    i = child.next;
  }
  return { tokens, next: i };
}

function tmTokenize(grammar: TmGrammar, text: string): ScopeToken[] {
  return tmScanRegion(text, flattenTm(grammar.patterns, grammar), grammar, null, '', 0).tokens;
}

function scopesAt(tokens: ScopeToken[], index: number): string[] {
  return tokens.filter((t) => t.start <= index && index < t.end).flatMap((t) => t.scopes);
}

function scopesOf(text: string, tokens: ScopeToken[], needle: string, occurrence = 0): string[] {
  let idx = -1;
  let from = 0;
  for (let n = 0; n <= occurrence; n++) {
    idx = text.indexOf(needle, from);
    assert.ok(idx >= 0, `sample text does not contain ${JSON.stringify(needle)}`);
    from = idx + 1;
  }
  return scopesAt(tokens, idx);
}

test('syntax highlighting: TextMate grammar tokenizes BloodScript, Prism/highlight.js grammars and Linguist kit are valid', async () => {
  const grammarPath = path.join(ROOT, 'editors', 'vscode', 'syntaxes', 'bloodscript.tmLanguage.json');
  const grammar = JSON.parse(fs.readFileSync(grammarPath, 'utf8')) as TmGrammar;

  // Shiki-compatible registration fields (Shiki consumes TextMate grammars directly).
  assert.equal(grammar.name, 'BloodScript');
  assert.equal(grammar.scopeName, 'source.bloodscript');
  assert.deepEqual(grammar.fileTypes, ['bloodscript', 'bs']);
  assert.ok(grammar.patterns.length >= 12);
  for (const include of ['#comments', '#strings', '#declarations', '#keywords', '#builtins', '#functions', '#properties', '#types', '#operators', '#punctuation']) {
    assert.ok(grammar.patterns.some((p) => p.include === include), `missing top-level ${include}`);
  }

  const tmSource = [
    '/// Adds two numbers.',
    'function add(a: number, b: number): number {',
    '    return a + b;',
    '}',
    '',
    '/** Block doc comment. */',
    '/* plain block comment */',
    'let maybe: number? = null;',
    'const ok: boolean = true;',
    'const user: User = { name: "Ada", scores: [1, 2.5] };',
    'if (maybe != null && ok) {',
    '    console.log(`sum ${add(1, maybe)} and ${ { key: add(2, 3) }.key}`);',
    '}',
    'try {',
    '    const parsed = JSON.parse("{}");',
    '    const value = parsed ?? null;',
    '    req.method();',
    '    parseInt("42");',
    '} catch (err) {',
    '    throw err;',
    '}',
  ].join('\n');
  const tmTokens = tmTokenize(grammar, tmSource);
  const checkScope = (needle: string, scope: string, occurrence = 0): void => {
    const scopes = scopesOf(tmSource, tmTokens, needle, occurrence);
    assert.ok(scopes.includes(scope), `expected ${JSON.stringify(needle)} (#${occurrence}) to have ${scope}, got [${scopes.join(', ')}]`);
  };

  checkScope('Adds two numbers', 'comment.line.documentation.bloodscript');
  checkScope('Block doc comment', 'comment.block.documentation.bloodscript');
  checkScope('plain block comment', 'comment.block.bloodscript');
  checkScope('add', 'meta.function.bloodscript');
  checkScope('add', 'entity.name.function.bloodscript');
  checkScope('function', 'keyword.declaration.function.bloodscript');
  checkScope('let', 'keyword.declaration.bloodscript');
  checkScope('number,', 'storage.type.bloodscript');
  checkScope('null', 'constant.language.null.bloodscript');
  checkScope('true', 'constant.language.boolean.bloodscript');
  checkScope('User', 'entity.name.type.bloodscript');
  checkScope('Ada', 'string.quoted.double.bloodscript');
  checkScope('2.5', 'constant.numeric.float.bloodscript');
  checkScope('1, 2.5', 'constant.numeric.integer.bloodscript');
  checkScope('if', 'keyword.control.bloodscript');
  checkScope('!=', 'keyword.operator.bloodscript');
  checkScope('&&', 'keyword.operator.bloodscript');
  checkScope('console', 'support.class.builtin.bloodscript');
  checkScope('log', 'entity.name.function.member.bloodscript');
  checkScope('sum ', 'string.template.bloodscript');
  checkScope('${', 'punctuation.section.embedded.bloodscript');
  checkScope('add(1', 'entity.name.function.call.bloodscript');
  checkScope('add(2', 'entity.name.function.call.bloodscript');
  checkScope('JSON', 'support.class.builtin.bloodscript');
  checkScope('parse(', 'entity.name.function.member.bloodscript');
  checkScope('??', 'keyword.operator.bloodscript');
  checkScope('req', 'support.class.builtin.bloodscript');
  checkScope('method', 'entity.name.function.member.bloodscript');
  checkScope('parseInt', 'support.function.builtin.bloodscript');
  checkScope('catch', 'keyword.control.bloodscript');
  checkScope('throw', 'keyword.control.bloodscript');

  // Optional type marker `?` after a type is an operator, not part of the type name.
  const optIndex = tmSource.indexOf('number?') + 'number'.length;
  assert.ok(scopesAt(tmTokens, optIndex).includes('keyword.operator.bloodscript'));
  // Object braces inside a template interpolation are balanced: `.key` is still a property token
  // and the whole template keeps its string.template scope.
  const dotKey = tmSource.indexOf('}.key') + 2;
  const keyScopes = scopesAt(tmTokens, dotKey);
  assert.ok(keyScopes.includes('variable.other.property.bloodscript'), `key scopes: ${keyScopes.join(', ')}`);
  assert.ok(keyScopes.includes('string.template.bloodscript'), `key scopes: ${keyScopes.join(', ')}`);
  // The object literal key inside the interpolation is not mistaken for a type name.
  assert.ok(!scopesOf(tmSource, tmTokens, 'key: add').includes('entity.name.type.bloodscript'));
  // Comment markers inside strings are not comments, and `/**/` is a plain (empty) block comment.
  const emptyBlock = tmTokenize(grammar, '/**/ let x = 1;');
  assert.ok(scopesOf('/**/ let x = 1;', emptyBlock, 'let').includes('keyword.declaration.bloodscript'));
  assert.ok(!scopesOf('/**/ let x = 1;', emptyBlock, '**/').includes('comment.block.documentation.bloodscript'));
  const doubleString = 'let s = "// not a comment"; let y = 2;';
  const stringTokens = tmTokenize(grammar, doubleString);
  assert.ok(scopesOf(doubleString, stringTokens, 'not a comment').includes('string.quoted.double.bloodscript'));
  assert.ok(!scopesOf(doubleString, stringTokens, 'not a comment').includes('comment.line.double-slash.bloodscript'));
  assert.ok(scopesOf(doubleString, stringTokens, 'let', 1).includes('keyword.declaration.bloodscript'));

  // Prism: registers `bloodscript` and the `bs` alias on globalThis.Prism.
  const prismPath = path.join(ROOT, 'editors', 'prism', 'bloodscript.js');
  const previousPrism = (globalThis as { Prism?: unknown }).Prism;
  (globalThis as { Prism?: unknown }).Prism = { languages: {} as Record<string, unknown> };
  try {
    await import(pathToFileURL(prismPath).href + `?test=${Date.now()}`);
    const prism = (globalThis as { Prism?: { languages: Record<string, any> } }).Prism!;
    const pg = prism.languages.bloodscript;
    assert.ok(pg, 'Prism grammar did not register');
    assert.equal(prism.languages.bs, pg, 'Prism alias bs should point to the same grammar');
    assert.ok(Array.isArray(pg.comment) && pg.comment.length === 4);
    assert.ok(pg.keyword instanceof RegExp && pg.keyword.test('switch') && pg.keyword.test('async') && !pg.keyword.test('fooswitch'));
    assert.ok(pg.type.test('Map') && pg.builtin.test('parseInt') && pg.boolean.test('null'));
    const prismSample = 'function add(a: number?): number { return `x ${a ?? 1}`; } // done';
    assert.ok(pg['template-string'].pattern.test('`x ${a ?? 1}`'));
    assert.ok(pg['string'].some((s: { pattern: RegExp }) => s.pattern.test('"Ada"')));
    assert.ok(pg.comment.some((c: { pattern: RegExp }) => c.pattern.test('// done')));
    assert.ok(pg.operator.test('??') && pg.operator.test('=>'));
    assert.ok(pg.number.test('2.5'));
    assert.equal(pg['template-string'].inside.interpolation.inside.rest, pg, 'interpolation should recurse into the full grammar');
    assert.ok(prismSample.includes('??'));
  } finally {
    if (previousPrism === undefined) delete (globalThis as { Prism?: unknown }).Prism;
    else (globalThis as { Prism?: unknown }).Prism = previousPrism;
  }

  // highlight.js: factory returns a v11 grammar object without needing hljs helpers.
  const require = createRequire(import.meta.url);
  const hljsFactory = require(path.join(ROOT, 'editors', 'highlightjs', 'bloodscript.cjs'));
  assert.equal(typeof hljsFactory, 'function');
  const hl = hljsFactory({});
  assert.equal(hl.name, 'BloodScript');
  assert.deepEqual(hl.aliases, ['bs']);
  const keywordWords = hl.keywords.keyword.split(' ');
  for (const word of ['if', 'else', 'while', 'do', 'for', 'switch', 'try', 'catch', 'throw', 'let', 'const', 'function', 'async', 'await', 'import', 'from', 'as']) {
    assert.ok(keywordWords.includes(word), `highlight.js keywords missing ${word}`);
  }
  const typeWords = hl.keywords.type.split(' ');
  for (const word of ['number', 'float', 'string', 'boolean', 'void', 'bytes', 'Json', 'Map', 'Set', 'Promise', 'Event', 'Element']) {
    assert.ok(typeWords.includes(word), `highlight.js types missing ${word}`);
  }
  assert.deepEqual(hl.keywords.literal.split(' '), ['true', 'false', 'null']);
  for (const word of ['console', 'Math', 'JSON', 'parseInt', 'nowMs', 'mapNew', 'setNew', 'fetch', 'dbOpen', 'jsonField']) {
    assert.ok(hl.keywords.built_in.split(' ').includes(word), `highlight.js built-ins missing ${word}`);
  }
  const hlScopes = hl.contains.map((mode: { scope?: string }) => mode.scope);
  for (const scope of ['comment', 'string', 'number', 'title.function', 'operator', 'punctuation']) {
    assert.ok(hlScopes.includes(scope), `highlight.js grammar missing ${scope}`);
  }
  const titleMode = hl.contains.find((mode: { scope?: string }) => mode.scope === 'title.function');
  assert.ok(titleMode.begin.test('add('), 'title.function should match call names');
  assert.ok(!titleMode.begin.test('if ('), 'title.function must not swallow keyword if');
  assert.ok(!titleMode.begin.test('catch ('), 'title.function must not swallow keyword catch');
  const commentModes = hl.contains.filter((mode: { scope?: string }) => mode.scope === 'comment');
  assert.equal(commentModes.length, 4, 'expected doc line, line, doc block and block comment modes');
  assert.equal('/// doc'.search(commentModes[0].begin), 0, 'doc line comment wins at ///');
  assert.equal('// line'.search(commentModes[1].begin), 0, 'line comment matches at //');
  assert.ok('/// doc'.search(commentModes[1].begin) > 0, 'plain line comment starts after the doc prefix');
  assert.equal('/** doc */'.search(commentModes[2].begin), 0, 'doc block comment matches at /**');
  assert.ok('/**/'.search(commentModes[2].begin) !== 0, 'doc block comment must not start on /**/');
  assert.equal('/**/'.search(commentModes[3].begin), 0, 'plain block comment matches /**/');
  for (const mode of hl.contains) {
    for (const key of ['begin', 'end']) {
      if (mode[key] !== undefined) assert.ok(mode[key] instanceof RegExp, `highlight.js mode ${key} must be a RegExp`);
    }
  }

  // Shiki docs and Linguist kit.
  const shikiDoc = fs.readFileSync(path.join(ROOT, 'editors', 'shiki', 'README.md'), 'utf8');
  assert.ok(shikiDoc.includes('createHighlighter') && shikiDoc.includes('bloodscript.tmLanguage.json'));
  const linguistDir = path.join(ROOT, 'editors', 'linguist');
  const linguistDoc = fs.readFileSync(path.join(linguistDir, 'LINGUIST.md'), 'utf8');
  assert.ok(linguistDoc.includes('prepared, not submitted'));
  assert.ok(linguistDoc.includes('tm_scope: source.bloodscript'));
  assert.ok(linguistDoc.includes('".bloodscript"'));
  for (const owner of ['Bikeshed', 'Bluespec BH', 'BrighterScript']) {
    assert.ok(linguistDoc.includes(owner), `LINGUIST.md should mention the .bs conflict with ${owner}`);
  }
  const samplesDir = path.join(linguistDir, 'samples', 'BloodScript');
  assert.deepEqual(fs.readdirSync(samplesDir).filter((f) => f.endsWith('.bloodscript')).sort(), [
    'guestbook_server.bloodscript',
    'word_stats.bloodscript',
  ]);
  const wordStats = path.join(samplesDir, 'word_stats.bloodscript');
  const checkRes = runCli(['check', wordStats]);
  assert.equal(checkRes.status, 0, `word_stats.bloodscript should type-check: ${norm(checkRes.stdout + checkRes.stderr)}`);
  // The server sample uses render("views/index.html", ...): verify it compiles with a stub view.
  withTempDir((dir) => {
    fs.copyFileSync(path.join(samplesDir, 'guestbook_server.bloodscript'), path.join(dir, 'guestbook_server.bloodscript'));
    fs.mkdirSync(path.join(dir, 'views'));
    fs.writeFileSync(path.join(dir, 'views', 'index.html'), '<h1>{{ title }}</h1>\n', 'utf8');
    try {
      compileServerFile(path.join(dir, 'guestbook_server.bloodscript'));
    } catch (err) {
      assert.fail(`guestbook_server.bloodscript should compile in server mode: ${err instanceof Error ? err.message : String(err)}`);
    }
  });
});

test('CLI help lists the Phase 14 tooling commands', () => {
  const res = runCli(['help']);
  assert.equal(res.status, 0);
  const text = norm(res.stdout);
  for (const cmd of ['bloodscript fmt', 'bloodscript lint', 'bloodscript test', 'bloodscript doc', 'bloodscript new', 'bloodscript pkg']) {
    assert.ok(text.includes(cmd), `help should mention ${cmd}`);
  }
});
