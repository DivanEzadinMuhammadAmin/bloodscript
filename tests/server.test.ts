// Server mode tests: compile checks, template compiler, and end-to-end HTTP tests against
// a real native server executable built by Blood.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileAll, compileServer, compileServerFile } from '../src/compiler.ts';
import { serverPackageManifest } from '../src/codegen_server.ts';
import { CompileError } from '../src/diagnostics.ts';
import { bloodSpawn, childEnv } from '../src/toolchain.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.ts');
const NOTES = path.join(ROOT, 'examples', 'server', 'notes');
const NOTES_ENTRY = path.join(NOTES, 'server.bloodscript');

function withTempDir(fn: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-server-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function serverErrorsOf(src: string, baseDir: string): string[] {
  try {
    compileServer(src, baseDir);
    return [];
  } catch (e) {
    if (e instanceof CompileError) return e.diagnostics.map((d) => `${d.line}:${d.col}: ${d.message}`);
    throw e;
  }
}

function hasServerError(src: string, baseDir: string, fragment: string): void {
  const es = serverErrorsOf(src, baseDir);
  assert.ok(es.some((e) => e.includes(fragment)), `expected error containing ${JSON.stringify(fragment)}, got:\n${es.join('\n') || '(none)'}`);
}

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

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface RunningServer {
  base: string;
  port: number;
  stdout: () => string;
  stderr: () => string;
  /** Resolves with the exit code once the process exits, or 'timeout' after ms milliseconds. */
  waitExit: (ms: number) => Promise<number | null | 'timeout'>;
  stop: () => Promise<void>;
}

// One build per distinct generated program per test-file run (restarts reuse the executable).
const BUILD_CACHE = path.join(os.tmpdir(), `bloodscript-srv-cache-${process.pid}`);
process.on('exit', () => {
  try {
    fs.rmSync(BUILD_CACHE, { recursive: true, force: true });
  } catch {
    // best effort cleanup
  }
});

function buildServerExe(compiled: ReturnType<typeof compileServer>): string {
  const manifest = serverPackageManifest(compiled.usesDb);
  const hash = crypto.createHash('sha256').update(manifest + '\n' + compiled.blood).digest('hex').slice(0, 20);
  const cacheDir = path.join(BUILD_CACHE, hash);
  const exe = path.join(cacheDir, process.platform === 'win32' ? 'srv.exe' : 'srv');
  if (fs.existsSync(exe)) return exe;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-srv-build-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.blood'), manifest, 'utf8');
    fs.writeFileSync(path.join(dir, 'main.blood'), compiled.blood, 'utf8');
    if (compiled.usesDb) {
      const lock = bloodSpawn(['pkg', 'lock'], dir);
      if (lock.status !== 0) throw new Error(`blood pkg lock failed:\n${lock.stdout}${lock.stderr}`);
    }
    fs.mkdirSync(cacheDir, { recursive: true });
    const build = bloodSpawn(['build', 'bs_script.main', '-o', exe], dir);
    if (build.status !== 0) throw new Error(`blood build failed:\n${build.stdout}${build.stderr}`);
    return exe;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Compiles a server entry with compileServer, builds the native exe with Blood and starts it on a free port. */
async function startServer(entryPath: string, cwd: string, extraEnv: Record<string, string> = {}): Promise<RunningServer> {
  const compiled = compileServerFile(entryPath);
  const exe = buildServerExe(compiled);
  const port = await freePort();
  const child: ChildProcess = spawn(exe, [], {
    cwd,
    env: { ...childEnv(), PORT: String(port), ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderrText = '';
  let stdoutText = '';
  child.stderr?.on('data', (d: Buffer) => {
    stderrText += d.toString('utf8');
  });
  child.stdout?.on('data', (d: Buffer) => {
    stdoutText += d.toString('utf8');
  });
  let exited = false;
  let exitCode: number | null = null;
  child.on('exit', (code) => {
    exited = true;
    exitCode = code;
  });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 120; i++) {
    if (child.exitCode !== null) break;
    try {
      await fetch(base + '/__ready_probe__');
      ready = true;
      break;
    } catch {
      await sleep(50);
    }
  }
  if (!ready) {
    child.kill();
    throw new Error(`server did not become ready on ${base}; stderr: ${stderrText}`);
  }
  return {
    base,
    port,
    stdout: () => stdoutText,
    stderr: () => stderrText,
    waitExit: async (ms: number) => {
      const started = Date.now();
      while (!exited && Date.now() - started < ms) await sleep(15);
      return exited ? exitCode : 'timeout';
    },
    stop: async () => {
      if (child.exitCode === null) {
        child.kill();
        for (let i = 0; i < 40 && child.exitCode === null; i++) await sleep(25);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
      await sleep(50);
    },
  };
}

/** Copies the notes example into a fresh temp dir and starts a server there (isolated notes.txt). */
async function startNotesFresh(): Promise<RunningServer> {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-notes-'));
  fs.cpSync(NOTES, work, { recursive: true });
  const server = await startServer(path.join(work, 'server.bloodscript'), work);
  const baseStop = server.stop;
  return {
    ...server,
    stop: async () => {
      await baseStop();
      fs.rmSync(work, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------- compiler tests

test('server compiler: state struct, routes, template function and runtime', () => {
  const out = compileServer(fs.readFileSync(NOTES_ENTRY, 'utf8'), NOTES);
  assert.equal(out.port, '8080i64');
  assert.equal(out.staticCount, 1);
  assert.equal(out.templateCount, 1);
  assert.deepEqual(out.routes, [
    { method: 'GET', pattern: '/' },
    { method: 'GET', pattern: '/api/notes' },
    { method: 'POST', pattern: '/api/notes' },
    { method: 'GET', pattern: '/visits' },
    { method: 'GET', pattern: '/hello/{name}' },
    { method: 'GET', pattern: '/about' },
  ]);
  assert.match(out.blood, /namespace bs_script/);
  assert.match(
    out.blood,
    /struct BsState \{\n    v\d+_title: str\n    v\d+_notes: Vec<str>\n    bw_sessions: Map<str, str>\n    bw_sess_exp: Map<str, i64>\n    bw_sess_writes: i64\n    bw_session_ttl: i64\n    bw_secret: str\n    bw_logging: bool\n    bw_shutdown_token: str\n    bw_env: Map<str, str>\n    bw_stop: bool\n\}/,
  );
  // template fn: escaped interpolation, if/else, for loop
  assert.match(out.blood, /priv fn bs_tpl_1\(d: BsObj1\) -> str \{/);
  assert.match(out.blood, /out\.push\(bsw_html_escape\(d\.f_title\)\)/);
  assert.match(out.blood, /out\.push\("\$\{d\.f_count\}"\)/);
  assert.match(out.blood, /if d\.f_hasNotes \{/);
  assert.match(out.blood, /for v_t0_note_0 in d\.f_notes \{/);
  assert.match(out.blood, /out\.push\(bsw_html_escape\(v_t0_note_0\)\)/);
  // dispatch (GET routes also serve HEAD; wrong-method requests record Allow for 405)
  assert.match(out.blood, /if \(rq\.method == "GET" \|\| rq\.method == "HEAD"\) && bsw_match_route\(mut rq, "\/"\) \{\n\s+fn_home\(mut st, mut rq\)\n\s+return/);
  assert.match(out.blood, /if \(rq\.method == "GET" \|\| rq\.method == "HEAD"\) && bsw_match_route\(mut rq, "\/hello\/\{name\}"\) \{\n\s+fn_hello\(mut rq\)\n\s+return/);
  assert.match(out.blood, /rq\.allow = bsw_allow_add\(rq\.allow\.clone\(\), "GET"\)/);
  assert.match(out.blood, /bsw_serve_static\(mut rq, "\/assets", "public"\)/);
  // server loop + helpers
  assert.match(out.blood, /priv fn bsw_json_string\(s: str\) -> str \{/);
  assert.match(out.blood, /priv fn bsw_json_path\(body: str, path: str\) -> str \{/);
  assert.match(out.blood, /priv fn bsw_cookie\(headers: str, name: str\) -> str \{/);
  assert.match(out.blood, /priv fn bsw_session_get\(rq: BswCtx, st: BsState, key: str\) -> str needs \{ std\.sys\.Clock \} \{/);
  assert.match(out.blood, /priv fn bsw_session_set\(mut rq: BswCtx, mut st: BsState, key: str, value: str\) needs \{ std\.sys\.Clock, std\.sys\.Random \} \{/);
  assert.match(out.blood, /priv fn bsw_cookie_valid\(rq: BswCtx, st: BsState\) -> \(str, bool\) needs \{ std\.sys\.Clock \} \{/);
  assert.match(out.blood, /std\.crypto\.hmac_sha256\(kb, data\.view_of\(\)\)/);
  assert.match(out.blood, /priv fn bsw_pw_hash\(pw: str\) -> str needs \{ std\.sys\.Random \} \{/);
  assert.match(out.blood, /priv fn bsw_pw_verify\(pw: str, stored: str\) -> bool \{/);
  assert.match(out.blood, /std\.crypto\.ScryptParams\.interactive\(\)/);
  assert.match(out.blood, /priv fn bsw_file_read\(path: str, fallback: str\) -> str needs \{ std\.sys\.Fs \} \{/);
  assert.match(out.blood, /priv fn bsw_file_write\(path: str, text: str\) needs \{ std\.sys\.Fs \} \{/);
  assert.match(out.blood, /priv fn bsw_file_write_bytes\(path: str, data: Vec<u8>\) -> bool needs \{ std\.sys\.Fs \} \{/);
  assert.match(out.blood, /bsw_file_read\("notes\.txt", ""\)/);
  // concurrent workers + keep-alive + timeouts runtime
  assert.match(out.blood, /priv fn bsw_handle_locked\(mut st: BsState, full: \[u8\]\) -> \(Vec<u8>, bool\) needs \{ std\.sys\.Stdio[^}]*\} \{/);
  assert.match(out.blood, /priv fn bsw_handle_locked\(mut st: BsState, full: \[u8\]\) -> \(Vec<u8>, bool\) needs \{[^}]*std\.sys\.Clock[^}]*\} \{/);
  assert.match(out.blood, /priv fn bsw_serve_client\(move client: std\.os\.Fd, mut cpoller: std\.sys\.Poller/);
  assert.match(out.blood, /priv fn bsw_worker_loop\(listener: std\.os\.Fd, move state: std\.sync\.Shared<std\.sync\.Mutex<BsState>>, bsw_idle_ns: u64, bsw_read_ns: u64, bsw_limit: u64\) needs \{ std\.sys\.Net, std\.sys\.Poll[^}]*\} fails \{ std\.sys\.IoError \} \{/);
  assert.match(out.blood, /std\.sys\.Poll\.register_fd\(mut cpoller, std\.os\.Fd\.borrow\(client\), std\.sys\.Token \{ raw: 1u64 \}, std\.sys\.Interest\.of\(\.Readable\)\)/);
  assert.match(out.blood, /std\.sys\.Poll\.wait\(mut poller, mut events, \.Some\(slice_ns\.to_u64\(\)\)\) \?\? 0u64/);
  assert.match(out.blood, /let bsw_idle_ns = bsw_env_u64\("IDLE_TIMEOUT_MS", 5000u64\) \* 1000000u64/);
  assert.match(out.blood, /let bsw_read_ns = bsw_env_u64\("READ_TIMEOUT_MS", 10000u64\) \* 1000000u64/);
  assert.match(out.blood, /let bsw_limit = bsw_env_u64\("MAX_BODY_BYTES", 1048576u64\)/);
  assert.match(out.blood, /bw_sessions: Map\.new\(\),/);
  assert.match(out.blood, /bw_secret: bsw_random_hex\(32u64\),/);
  assert.match(out.blood, /std\.sync\.Shared\.new_mutex<BsState>\(BsState \{/);
  assert.match(out.blood, /provide \{ std\.tasks\.PoolTasks \} \{/);
  assert.match(out.blood, /let bsw_workers = 16u64/);
  assert.match(out.blood, /let bsw_env_workers = bsw_env_u64\("WORKERS", 0u64\)/);
  assert.match(out.blood, /let \(resp, close_conn\): \(Vec<u8>, bool\) = outcome/);
  assert.match(out.blood, /let conn = if rq\.close \{ "close" \} else \{ "keep-alive" \}/);
  assert.match(out.blood, /Connection: \$\{conn\}/);
  assert.match(out.blood, /let bsw_env_port = bsw_env_u64\("PORT", 0u64\)/);
  assert.match(out.blood, /std\.sys\.Net\.set_nonblocking\(listener, true\) \?\? \(\)/);
  assert.match(out.blood, /std\.sys\.Net\.listen\(std\.sys\.SocketAddr\.localhost\(bsw_port\), std\.sys\.ListenOptions \{\}\)\?/);
  assert.match(out.blood, /@overflow\(wrap\)\npriv fn fn_home\(mut st: BsState, mut rq: BswCtx\) \{/);
  assert.equal(out.usesDb, false);
  // render call inlined to the template function
  assert.match(out.blood, /bs_tpl_1\(BsObj1 \{ f_count:/);
});

test('server built-ins are rejected outside server mode', () => {
  try {
    compileAll('function home(): void { res.text("x"); session.set("a", "b"); }\nroute("GET", "/", home);\nlet saved = fileRead("a.txt", "");');
    assert.fail('expected a CompileError');
  } catch (e) {
    assert.ok(e instanceof CompileError);
    const msgs = e.diagnostics.map((d) => d.message).join('\n');
    assert.match(msgs, /'route' is a server-mode built-in and is only available when compiling a server/);
    assert.match(msgs, /'res' is only available in server mode/);
    assert.match(msgs, /'session' is only available in server mode/);
    assert.match(msgs, /'fileRead' is a server-mode built-in and is only available when compiling a server/);
  }
});

test('server compiler validation errors', async () => {
  await withTempDir((dir) => {
    hasServerError('function h(): void { route("GET", "/", h); }', dir, "'route' can only be used at the top level");
    hasServerError('function h(n: number): void { }\nroute("GET", "/", h);', dir, "route handler 'h' must take no parameters and return void");
    hasServerError('function h(): void { }\nroute("GET", "/x", 5);', dir, 'route() expects the name of a top-level handler function');
    hasServerError('const m = "GET";\nfunction h(): void { }\nroute(m, "/", h);', dir, 'route() method must be a string literal');
    hasServerError('function h(): void { }\nroute("FETCH", "/", h);', dir, "unsupported route method 'FETCH'");
    hasServerError('function h(): void { }\nroute("GET", "x", h);', dir, "route pattern must start with '/'");
    hasServerError('function h(): void { }\nroute("GET", "/", nope);', dir, "unknown route handler function 'nope'");
    hasServerError('function h(): void { listen(9000); }', dir, "'listen' can only be used at the top level");
    hasServerError('listen("x");', dir, "argument 1 of 'listen' must be number, got string");
    hasServerError('static("/x");', dir, "'static' expects 2 arguments (url prefix, directory), got 1");
    hasServerError('function h(): void { req.foo(); }', dir, "unknown request function 'req.foo'");
    hasServerError('function h(): void { res.foo(); }', dir, "unknown response function 'res.foo'");
    hasServerError('function h(): void { res.status("x"); }', dir, "argument 1 of 'res.status' must be number, got string");
    hasServerError('function h(): void { const t = req.query(); }', dir, "'req.query' expects 1 argument, got 0");
    hasServerError('function h(): void { res.html(5); }', dir, "argument 1 of 'res.html' must be string, got number");
    hasServerError('function h(): void { res.cookie("a"); }', dir, "'res.cookie' expects 2 or 3 arguments (name, value[, options]), got 1");
    hasServerError('function h(): void { res.cookie("a", "b", { bogus: 1 }); }', dir, "unknown cookie option 'bogus'");
    hasServerError('function h(): void { res.cookie("a", "b", { sameSite: "Sometimes" }); }', dir, "cookie option 'sameSite' must be \"Lax\", \"Strict\" or \"None\"");
    hasServerError('function h(): void { res.redirect("/x", "303"); }', dir, "argument 2 of 'res.redirect' must be number");
    hasServerError('function h(): void { res.bytes("x", "image/png"); }', dir, "argument 1 of 'res.bytes' must be bytes, got string");
    hasServerError('function h(): void { const d = req.file(); }', dir, "'req.file' expects 1 argument, got 0");
    hasServerError('function h(): void { const n = bytesLen("hi"); }', dir, "argument 1 of 'bytesLen' must be bytes, got string");
    hasServerError('function h(): void { const s: string = req.file("f"); }', dir, "type mismatch");
    hasServerError('function h(): void { const b: bytes = "text"; }', dir, "type mismatch");
    hasServerError('function h(): void { const b: bytes = bytesFromText("hi"); const s = `${b}`; }', dir, 'cannot interpolate a value of type bytes');
    hasServerError('function h(): void { const b = bytesFromText("a"); const c = b == b; }', dir, 'operator \'==\' cannot compare bytes and bytes');
    hasServerError('function h(): void { fileWriteBytes("a"); }', dir, "'fileWriteBytes' expects 2 arguments, got 1");
    hasServerError('function h(): void { env(5); }', dir, "argument 1 of 'env' must be string, got number");
    hasServerError('function h(): void { hashPassword(); }', dir, "'hashPassword' expects 1 argument, got 0");
    hasServerError('function h(): void { verifyPassword("a"); }', dir, "'verifyPassword' expects 2 arguments, got 1");
    hasServerError('function h(): void { const x = csrfToken(1); }', dir, "'csrfToken' expects 0 arguments, got 1");
    hasServerError('function h(): void { csrfCheck(5); }', dir, "argument 1 of 'csrfCheck' must be string, got number");
    hasServerError('function h(): void { session.destroy(1); }', dir, "'session.destroy' expects 0 arguments, got 1");
    hasServerError('function h(): void { dbExec("SELECT 1", []); }', dir, "'dbExec'/'dbQuery'/'dbScript' need a database: add dbOpen(\"data.db\") at the top level");
    hasServerError('function h(): void { dbOpen("x.db"); }', dir, "'dbOpen' can only be used at the top level");
    hasServerError('dbOpen("a.db"); dbOpen("b.db");', dir, "'dbOpen' can only be called once per server program");
    hasServerError('dbOpen("a.db"); function h(): void { const r = dbQuery("SELECT 1", [], { x: [1] }); }', dir, "dbQuery row field 'x' must be number, float, string or boolean");
    hasServerError('dbOpen("a.db"); function h(): void { const r = dbQuery("SELECT 1", [], 5); }', dir, "argument 3 of 'dbQuery' must be an object literal");
    hasServerError('function h(): void { dbScript(5); }', dir, "argument 1 of 'dbScript' must be string, got number");
    hasServerError('function h(): void { dbExec("SELECT 1", "x"); }', dir, "argument 2 of 'dbExec' must be string[], got string");
    hasServerError('dbOpen("a.db");\nconst ready = dbScript("CREATE TABLE t(x)");', dir, "'dbScript' cannot be used in a top-level variable initializer");
    hasServerError('const tok = csrfToken();', dir, "'csrfToken' cannot be used in a top-level variable initializer");
    hasServerError('const user = session.get("user");', dir, "'session.get' cannot be used in a top-level variable initializer");
    hasServerError('function h(): void { const x = req.json(); }', dir, "'req.json' expects 1 argument, got 0");
    hasServerError('function h(): void { const x = req.json(5); }', dir, "argument 1 of 'req.json' must be string, got number");
    hasServerError('function h(): void { session.foo(); }', dir, "unknown session function 'session.foo'");
    hasServerError('function h(): void { const x = session.get(); }', dir, "'session.get' expects 1 argument, got 0");
    hasServerError('function h(): void { session.set("a", 1); }', dir, "argument 2 of 'session.set' must be string, got number");
    hasServerError('function h(): void { const x = session.get(5); }', dir, "argument 1 of 'session.get' must be string, got number");
    hasServerError('function h(): void { const x = fileRead("a"); }', dir, "'fileRead' expects 2 arguments, got 1");
    hasServerError('function h(): void { const x = fileRead(5, "x"); }', dir, "argument 1 of 'fileRead' must be string, got number");
    hasServerError('fileWrite("a");', dir, "'fileWrite' expects 2 arguments, got 1");
    hasServerError('let x = 1;\nlet y = x + 1;', dir, "top-level variable 'x' cannot be referenced in another top-level initializer on the server backend");
    hasServerError('function h(): void { res.html(render("missing.html", { a: 1 })); }', dir, "template file not found: 'missing.html'");
    hasServerError('function h(): void { const s = render("t.html", "nope"); }', dir, 'render() data must be an object literal');
    hasServerError('function h(): void { render("t.html"); }', dir, "'render' expects 2 arguments (template file, data object), got 1");
  });
});

test('server compiler: non-void top-level statements, globals of any type, custom port', () => {
  const out = compileServer(
    `
    let items: string[] = ["a", "b"];
    let count = 0;
    function add(s: string): void { items.push(s); count += 1; }
    function list(): void { res.json("n=" + count + " first=" + items[0]); }
    route("GET", "/list", list);
    listen(3000);
    count = 5;
    `,
    process.cwd(),
  );
  assert.equal(out.port, '3000i64');
  assert.match(out.blood, /struct BsState \{\n    v\d+_items: Vec<str>\n    v\d+_count: i64\n    bw_sessions: Map<str, str>\n    bw_sess_exp: Map<str, i64>\n    bw_sess_writes: i64\n    bw_session_ttl: i64\n    bw_secret: str\n    bw_logging: bool\n    bw_shutdown_token: str\n    bw_env: Map<str, str>\n    bw_stop: bool\n\}/);
  assert.match(out.blood, /st\.v\d+_count = 5i64/);
  // state-only functions receive (mut st) and are called with mut st
  assert.match(out.blood, /priv fn fn_list\(mut st: BsState, mut rq: BswCtx\) \{/);
  assert.match(out.blood, /fn_list\(mut st, mut rq\)/);
});

test('server compiler: database, bytes, security built-ins and fault guards', () => {
  const out = compileServer(
    `
    dbOpen("data/app.db");
    dbScript("CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY, name TEXT NOT NULL)");
    function add(): void {
        const n = dbExec("INSERT INTO items(name) VALUES(?)", [req.form("name")]);
        res.json("{" + jsonString("changes") + ":" + n + "}");
    }
    function list(): void {
        const rows = dbQuery("SELECT id, name FROM items ORDER BY id", [], { id: 0, name: "" });
        const first = rows[0];
        res.text(first.name + " #" + rows.length);
    }
    function crash(): void {
        const xs = [1, 2];
        const i = parseInt(req.query("i"));
        const a = 10 / i;
        const b = 10 % i;
        const v = xs[i];
        xs[i] = a + b;
        res.text("v=" + v);
    }
    function safe(): void {
        const s = "plain";
        res.text(s);
    }
    function upload(): void {
        const data = req.file("doc");
        fileWriteBytes("doc.bin", data);
        res.bytes(fileReadBytes("doc.bin"), req.fileType("doc"));
    }
    function pw(): void {
        res.text(hashPassword("x") + verifyPassword("x", "h") + csrfToken() + csrfCheck("t"));
    }
    route("POST", "/items", add);
    route("GET", "/items", list);
    route("GET", "/crash", crash);
    route("GET", "/safe", safe);
    route("POST", "/upload", upload);
    route("GET", "/pw", pw);
    `,
    process.cwd(),
  );
  assert.equal(out.usesDb, true);
  assert.equal(out.dbPath, 'data/app.db');
  // generated package manifest pulls in the pure-Blood SQLite packages
  const manifest = serverPackageManifest(out.usesDb);
  assert.match(manifest, /Dep \{ name: "sql", source: \.Blood, caps: \[\.Clock\] \}/);
  assert.match(manifest, /Dep \{ name: "sql\.sqlite", source: \.Blood, caps: \[\.Clock, \.Fs, \.Stdio\] \}/);
  assert.match(manifest, /Grant \{ via: \["sql\.sqlite", "bsqlite"\], caps: \[\.Clock, \.Fs, \.Stdio\] \}/);
  assert.equal(serverPackageManifest(false), 'Package {\n    name: "bs_app"\n    src: "."\n    entry: "bs_script.main"\n}\n');
  // SQLite provider wraps main
  assert.match(out.blood, /pub fn main\(\) -> u8 needs \{[^}]*\} fails \{ sql\.Error \} \{/);
  assert.match(out.blood, /provide \{ std\.sys\.SystemFs, std\.sys\.Clock\.Live, sql\.sqlite\.Open\("data\/app\.db", sql\.sqlite\.OpenOptions \{\}\) \} \{/);
  assert.match(out.blood, /bw_env: bsw_env_snapshot\(\),/);
  // row structs with @derive(sql.Row) and per-shape query helpers
  assert.match(out.blood, /@derive\(sql\.Row\)\npriv struct BswDbRow1 \{\n    @sql\.Row\(column: "id"\)\n    f_id: i64\n    @sql\.Row\(column: "name"\)\n    f_name: str\n\}/);
  assert.match(out.blood, /priv fn bsw_db_query_1\(sql_text: str, params: \[str\]\) -> Vec<BsObj1> needs \{ sql\.Db \} \{/);
  assert.match(out.blood, /sql\.query_as<BswDbRow1>\(sql_text, vals\.view_of\(\)\)/);
  assert.match(out.blood, /priv fn bsw_db_exec\(sql_text: str, params: \[str\]\) -> i64 needs \{ sql\.Db \} \{/);
  assert.match(out.blood, /priv fn bsw_db_script\(sql_text: str\) -> bool needs \{ sql\.Db \} \{/);
  // dbOpen is compile-time only; dbScript runs once at startup under the state lock
  assert.doesNotMatch(out.blood, /bsw_init[\s\S]*dbOpen/);
  assert.match(out.blood, /let _ = bsw_db_script\(/);
  // functions that touch SQL take sql.Db; dispatch / worker / init propagate it
  assert.match(out.blood, /priv fn fn_add\(mut rq: BswCtx\) needs \{ sql\.Db \} \{/);
  assert.match(out.blood, /priv fn fn_pw\(mut st: BsState, mut rq: BswCtx\) needs \{ std\.sys\.Random, std\.sys\.Clock \} \{/);
  assert.match(out.blood, /priv fn bsw_dispatch\(mut st: BsState, mut rq: BswCtx\) needs \{[^}]*sql\.Db[^}]*\} \{/);
  // fault guards: @overflow(wrap), guarded division/modulo, guarded reads and writes
  assert.match(out.blood, /@overflow\(wrap\)\npriv fn fn_crash\(mut rq: BswCtx\) \{/);
  assert.match(out.blood, /let v\d+_a: i64 = bsw_div\(10i64, v\d+_i, mut rq\)/);
  assert.match(out.blood, /let v\d+_b: i64 = bsw_mod\(10i64, v\d+_i, mut rq\)/);
  assert.match(out.blood, /\(if v\d+_i >= 0i64 && \(v\d+_i\)\.to_u64\(\) < v\d+_xs\.len\(\) \{ v\d+_xs\[\(v\d+_i\)\.to_u64\(\)\] \} else \{ bsw_idx_fault\(mut rq, 0i64\) \}\)/);
  assert.match(out.blood, /if v\d+_i >= 0i64 && \(v\d+_i\)\.to_u64\(\) < v\d+_xs\.len\(\) \{ v\d+_xs\[\(v\d+_i\)\.to_u64\(\)\] = .* \} else \{ bsw_fault\(mut rq, "index out of range"\) \}/);
  // a function without state/ctx/fault stays plain and needs nothing
  assert.match(out.blood, /@overflow\(wrap\)\npriv fn fn_safe\(mut rq: BswCtx\) \{/);
  // bytes, uploads and security helpers in the runtime
  assert.match(out.blood, /priv fn bsw_parse_multipart\(mut rq: BswCtx\) \{/);
  assert.match(out.blood, /priv fn bsw_req_file\(rq: BswCtx, name: str\) -> Vec<u8> \{/);
  assert.match(out.blood, /priv fn bsw_res_bytes\(mut rq: BswCtx, ctype: str, data: Vec<u8>\) \{/);
  assert.match(out.blood, /let v\d+_data: Vec<u8> = bsw_req_file\(rq, "doc"\)/);
  assert.match(out.blood, /bsw_file_write_bytes\("doc\.bin", v\d+_data\.clone\(\)\)/);
  assert.match(out.blood, /bsw_res_bytes\(mut rq, bsw_req_file_type\(rq, "doc"\), bsw_file_read_bytes\("doc\.bin"\)\)/);
  // error handling: fault -> 500 response; 405 Allow; shutdown endpoint; HEAD; 413
  assert.match(out.blood, /bsw_log\("\[bs\] 500 \$\{rq\.method\} \$\{rq\.path\} \(\$\{fault_msg\}\)"\)/);
  assert.match(out.blood, /rq\.out_body = "500 Internal Server Error"/);
  assert.match(out.blood, /rq\.status = 405i64/);
  assert.match(out.blood, /rq\.path == "\/__shutdown"/);
  assert.match(out.blood, /let head_only = rq\.method == "HEAD"/);
  assert.match(out.blood, /let msg413 = "HTTP\/1\.1 413 Payload Too Large/);
  assert.match(out.blood, /bsw_log\("\[bs\] \$\{rq\.method\} \$\{rq\.path\} \$\{rq\.status\} \$\{ms\}ms"\)/);
  // env() reads the startup snapshot in state, not the host environment per call
  assert.match(out.blood, /priv fn bsw_env\(st: BsState, name: str\) -> str \{\n    st\.bw_env\.lookup\(name\.clone\(\)\) \?\? ""/);
});

// ---------------------------------------------------------------- template tests

test('template compiler: escaped, raw, if/else, nested loops', async () => {
  await withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, 'views'));
    fs.writeFileSync(
      path.join(dir, 'views', 't.html'),
      '<h1>{{ title }}</h1><p>{{{ rawHtml }}}</p>{% if show %}<b>{{ count }}</b>{% else %}<i>none</i>{% endif %}{% for g in groups %}<section><h2>{{ g.name }}</h2>{% for item in g.items %}<span>{{ item }}</span>{% endfor %}</section>{% endfor %}',
    );
    const out = compileServer(
      `
      function page(): void {
          const body = render("views/t.html", {
              title: "Hi",
              rawHtml: "<hr>",
              show: true,
              count: 3,
              groups: [{ name: "A", items: ["x", "y"] }],
          });
          res.html(body);
      }
      route("GET", "/", page);
      `,
      dir,
    );
    const blood = out.blood;
    assert.match(blood, /priv fn bs_tpl_1\(d: BsObj\d+\) -> str \{/);
    assert.match(blood, /out\.push\("<h1>"\)\n\s+out\.push\(bsw_html_escape\(d\.f_title\)\)/);
    assert.match(blood, /out\.push\(d\.f_rawHtml\)/); // raw interpolation is not escaped
    assert.match(blood, /if d\.f_show \{\n\s+out\.push\("<b>"\)\n\s+out\.push\("\$\{d\.f_count\}"\)/);
    assert.match(blood, /\} else \{\n\s+out\.push\("<i>none<\/i>"\)\n\s+\}/);
    assert.match(blood, /for v_t0_g_0 in d\.f_groups \{/);
    assert.match(blood, /out\.push\(bsw_html_escape\(v_t0_g_0\.f_name\)\)/);
    assert.match(blood, /for v_t1_item_0 in v_t0_g_0\.f_items \{/);
    assert.match(blood, /out\.push\(bsw_html_escape\(v_t1_item_0\)\)/);
  });
});

test('template compiler: type and syntax errors are reported with template positions', async () => {
  await withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, 'views'));
    const check = (tpl: string, fragment: string): void => {
      fs.writeFileSync(path.join(dir, 'views', 'bad.html'), tpl);
      hasServerError(
        'function page(): void { const b = render("views/bad.html", { name: "x", count: 1, flag: true, items: ["a"], user: { age: 3 } }); res.html(b); }',
        dir,
        fragment,
      );
    };
    check('{{ nope }}', "template views/bad.html:1:1: unknown template variable 'nope'");
    check('{{ user.name }}', "'user' has no field 'name'");
    check('{% if count %}x{% endif %}', "'if' condition 'count' must be boolean, got number");
    check('{% for x in name %}x{% endfor %}', "'for' needs an array, but 'name' is string");
    check('{% for x in items %}{{ x.y }}{% endfor %}', "'x' is of type string and has no field 'y'");
    check('{{ user }}', "cannot render a value of type { age: number } ('user')");
    check('{{ name }', "unclosed '{{'");
    check('{% if flag %}x', "unclosed '{% if %}' block (missing '{% endif %}')");
    check('{% endfor %}', "unexpected '{% endfor %}'");
    check('{% wat %}', "unknown template tag '{% wat %}'");
    check('{{ a b }}', "invalid template expression 'a b'");
  });
});

// ---------------------------------------------------------------- HTTP end-to-end tests

test('HTTP end-to-end: notes example (templates, form POST, redirect, JSON, params, static, 404/400)', async () => {
  const server = await startNotesFresh();
  try {
    // 1. initial page
    let res = await fetch(server.base + '/');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/html/);
    assert.equal(res.headers.get('connection'), 'keep-alive');
    let html = await res.text();
    assert.match(html, /<title>Notes<\/title>/);
    assert.match(html, /0 note\(s\)/);
    assert.match(html, /No notes yet\. Write the first one below\./);
    assert.doesNotMatch(html, /\{\{|\{%/);
    assert.equal(Number(res.headers.get('content-length')), Buffer.byteLength(html));

    // 2. add a note via form POST -> redirect
    res = await fetch(server.base + '/api/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'text=Buy+milk',
      redirect: 'manual',
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), '/');
    await res.text();

    // 3. add an XSS-ish note (url-encoded form body)
    res = await fetch(server.base + '/api/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'text=' + encodeURIComponent('<script>alert("x")</script>'),
      redirect: 'manual',
    });
    assert.equal(res.status, 302);
    await res.text();

    // 4. page now lists both notes; the HTML template escapes them
    res = await fetch(server.base + '/');
    html = await res.text();
    assert.match(html, /2 note\(s\)/);
    assert.match(html, /<li>Buy milk<\/li>/);
    assert.match(html, /<li>&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;<\/li>/);
    assert.ok(!html.includes('<script>alert("x")</script>'), 'note must be HTML-escaped in the template');
    assert.doesNotMatch(html, /No notes yet/);

    // 5. JSON API
    res = await fetch(server.base + '/api/notes');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
    const json = await res.text();
    assert.deepEqual(JSON.parse(json), ['Buy milk', '<script>alert("x")</script>']);

    // 5b. JSON API: POST with a JSON body uses req.json + jsonString
    res = await fetch(server.base + '/api/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'JSON note' }),
    });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get('x-note-count'), '3');
    assert.deepEqual(JSON.parse(await res.text()), { added: 'JSON note', count: 3 });
    res = await fetch(server.base + '/');
    html = await res.text();
    assert.match(html, /3 note\(s\)/);
    assert.match(html, /<li>JSON note<\/li>/);
    res = await fetch(server.base + '/api/notes');
    assert.deepEqual(JSON.parse(await res.text()), ['Buy milk', '<script>alert("x")</script>', 'JSON note']);

    // 6. route params + URL decoding
    res = await fetch(server.base + '/hello/Ada%20Lovelace');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/plain/);
    assert.equal(await res.text(), 'Hello, Ada Lovelace!');

    // 7. plain text route
    res = await fetch(server.base + '/about');
    assert.equal(await res.text(), 'BloodScript server mode - compiled by Blood.');

    // 8. static files
    res = await fetch(server.base + '/assets/style.css');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/css/);
    assert.match(await res.text(), /--accent/);
    res = await fetch(server.base + '/assets/missing.css');
    assert.equal(res.status, 404);
    res = await fetch(server.base + '/assets/%2e%2e/server.bloodscript');
    assert.notEqual(res.status, 200);

    // 9. wrong method -> 405 with Allow; unknown path -> 404; empty note -> 400 JSON
    res = await fetch(server.base + '/api/notes', { method: 'DELETE' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET, HEAD, POST');
    assert.equal(await res.text(), '405 Method Not Allowed');
    res = await fetch(server.base + '/api/notes', { method: 'POST' });
    assert.equal(res.status, 400, 'POST is an allowed method for /api/notes');
    res = await fetch(server.base + '/nope');
    assert.equal(res.status, 404);
    assert.equal(await res.text(), '404 Not Found');
    // HEAD is served by the GET route with headers but no body
    res = await fetch(server.base + '/about', { method: 'HEAD' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-length'), String('BloodScript server mode - compiled by Blood.'.length));
    assert.equal(await res.text(), '');
    res = await fetch(server.base + '/api/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'text=+++',
    });
    assert.equal(res.status, 400);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
    assert.deepEqual(JSON.parse(await res.text()), { error: 'text is required' });

    assert.equal(server.stderr(), '');
  } finally {
    await server.stop();
  }
});

test('HTTP end-to-end: keep-alive connection reuse and Connection: close', async () => {
  const server = await startNotesFresh();
  try {
    // Five sequential requests over one pooled keep-alive socket.
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const ports = new Set<number>();
    const results: Array<{ status: number; conn: string; body: string }> = [];
    const get = (p: string): Promise<{ status: number; conn: string; body: string }> =>
      new Promise((resolve, reject) => {
        const req = http.get({ host: '127.0.0.1', port: server.port, path: p, agent }, (res) => {
          if (res.socket) ports.add((res.socket as net.Socket).localPort ?? 0);
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c: string) => {
            body += c;
          });
          res.on('end', () => {
            resolve({ status: res.statusCode ?? 0, conn: String(res.headers.connection ?? ''), body });
          });
        });
        req.on('error', reject);
      });
    try {
      results.push(await get('/about'));
      results.push(await get('/hello/first'));
      results.push(await get('/api/notes'));
      results.push(await get('/about'));
      results.push(await get('/hello/second'));
    } finally {
      agent.destroy();
    }
    assert.equal(results.length, 5);
    for (const r of results) {
      assert.equal(r.status, 200);
      assert.equal(r.conn, 'keep-alive');
    }
    assert.equal(results[0].body, 'BloodScript server mode - compiled by Blood.');
    assert.equal(results[1].body, 'Hello, first!');
    assert.equal(results[4].body, 'Hello, second!');
    assert.equal(ports.size, 1, `expected all 5 requests on one TCP connection, saw local ports ${[...ports].join(', ')}`);

    // Explicit Connection: close is honored and the server closes the socket.
    const closeRes = await new Promise<{ conn: string; closed: boolean }>((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: server.port, path: '/about', headers: { Connection: 'close' }, agent: false }, (res) => {
        res.resume();
        const conn = String(res.headers.connection ?? '');
        res.on('end', () => {
          res.socket?.once('close', () => resolve({ conn, closed: true }));
          setTimeout(() => resolve({ conn, closed: res.socket?.destroyed ?? true }), 500);
        });
      });
      req.on('error', reject);
    });
    assert.equal(closeRes.conn, 'close');
    assert.equal(closeRes.closed, true);

    // Idle keep-alive connections are closed by the server after the ~5 s idle timeout.
    const idle = await new Promise<{ sawKeepAlive: boolean; closed: boolean; ms: number }>((resolve) => {
      const started = Date.now();
      let sawKeepAlive = false;
      let settled = false;
      const done = (closed: boolean): void => {
        if (settled) return;
        settled = true;
        resolve({ sawKeepAlive, closed, ms: Date.now() - started });
      };
      const sock = net.connect(server.port, '127.0.0.1', () => {
        sock.write('GET /about HTTP/1.1\r\nHost: x\r\n\r\n');
      });
      let data = '';
      sock.setEncoding('utf8');
      sock.on('data', (c: string) => {
        data += c;
        if (data.includes('keep-alive')) sawKeepAlive = true;
      });
      sock.on('error', () => done(true));
      sock.on('close', () => done(true));
      setTimeout(() => {
        sock.destroy();
        done(false);
      }, 9000);
    });
    assert.equal(idle.sawKeepAlive, true, 'expected a keep-alive response on the idle connection');
    assert.equal(idle.closed, true, 'expected the server to close the idle keep-alive connection');
    assert.ok(idle.ms >= 4000 && idle.ms <= 8500, `expected idle close after ~5 s, took ${idle.ms} ms`);
  } finally {
    await server.stop();
  }
});

test('HTTP end-to-end: concurrent requests share state safely across workers', async () => {
  const server = await startNotesFresh();
  try {
    const N = 30;
    const posts = await Promise.all(
      Array.from({ length: N }, (_, i) =>
        fetch(server.base + '/api/notes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: `note-${i}` }),
        }).then(async (r) => ({ status: r.status, body: (await r.json()) as { added: string; count: number } })),
      ),
    );
    for (const p of posts) assert.equal(p.status, 201);
    // Every request saw a distinct count 1..N: no lost updates under the state lock.
    const counts = posts.map((p) => p.body.count).sort((a, b) => a - b);
    assert.deepEqual(counts, Array.from({ length: N }, (_, i) => i + 1));

    const listRes = await fetch(server.base + '/api/notes');
    const list = (await JSON.parse(await listRes.text())) as string[];
    assert.equal(list.length, N);
    assert.deepEqual([...list].sort(), Array.from({ length: N }, (_, i) => `note-${i}`).sort());

    // Concurrent page renders while state is being read: all succeed with a consistent page.
    const pages = await Promise.all(Array.from({ length: 12 }, () => fetch(server.base + '/').then((r) => r.text())));
    for (const page of pages) {
      assert.match(page, new RegExp(`${N} note\\(s\\)`));
      assert.match(page, /<li>note-0<\/li>/);
    }
    assert.equal(server.stderr(), '');
  } finally {
    await server.stop();
  }
});

test('HTTP end-to-end: query, headers, raw body, custom status/headers, wildcard method', async () => {
  await withTempDir(async (dir) => {
    fs.writeFileSync(
      path.join(dir, 'srv.bloodscript'),
      `function info(): void {
    const q = req.query("q");
    const h = req.header("X-Test");
    res.header("X-Powered-By", "BloodScript");
    res.status(201);
    res.json("{\\"q\\": \\"" + q + "\\", \\"h\\": \\"" + h + "\\", \\"m\\": \\"" + req.method() + "\\", \\"p\\": \\"" + req.path() + "\\"}");
}

function echo(): void {
    res.text(req.body());
}

function anyMethod(): void {
    res.header("X-Any", "yes");
    res.text("method=" + req.method());
}

function jsonEcho(): void {
    const a = req.json("a");
    const n = req.json("n");
    const missing = req.json("missing");
    const nested = req.json("user.name");
    const arr = req.json("items.1");
    const deep = req.json("items.0.code");
    res.json("{\\"a\\": " + jsonString(a) + ", \\"n\\": " + jsonString(n) + ", \\"missing\\": " + jsonString(missing) + ", \\"nested\\": " + jsonString(nested) + ", \\"arr\\": " + jsonString(arr) + ", \\"deep\\": " + jsonString(deep) + "}");
}

function bumpVisit(): void {
    let n = parseInt(session.get("n"));
    n += 1;
    session.set("n", \`\${n}\`);
    res.text("visits=" + n);
}

function setCookie(): void {
    res.cookie("sid", "abc%20123");
    res.text("set");
}

function getCookie(): void {
    res.text("sid=[" + req.cookie("sid") + "] other=[" + req.cookie("other") + "]");
}

function clearCookie(): void {
    res.clearCookie("sid");
    res.text("cleared");
}

route("GET", "/info", info);
route("POST", "/echo", echo);
route("*", "/any", anyMethod);
route("POST", "/json", jsonEcho);
route("GET", "/set-cookie", setCookie);
route("GET", "/get-cookie", getCookie);
route("GET", "/clear-cookie", clearCookie);
route("GET", "/visit", bumpVisit);
`,
      'utf8',
    );
    const server = await startServer(path.join(dir, 'srv.bloodscript'), dir);
    try {
      // query + header + custom status/header
      let res = await fetch(server.base + '/info?q=hello%20world&x=1', { headers: { 'X-Test': 'abc' } });
      assert.equal(res.status, 201);
      assert.equal(res.headers.get('x-powered-by'), 'BloodScript');
      assert.match(res.headers.get('content-type') ?? '', /application\/json/);
      assert.deepEqual(JSON.parse(await res.text()), { q: 'hello world', h: 'abc', m: 'GET', p: '/info' });

      // missing header and missing query value -> empty strings
      res = await fetch(server.base + '/info');
      assert.equal(res.status, 201);
      assert.deepEqual(JSON.parse(await res.text()), { q: '', h: '', m: 'GET', p: '/info' });

      // raw body echo
      res = await fetch(server.base + '/echo', { method: 'POST', body: 'raw body text' });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
      assert.equal(await res.text(), 'raw body text');

      // wildcard method route accepts any method
      res = await fetch(server.base + '/any', { method: 'PUT' });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-any'), 'yes');
      assert.equal(await res.text(), 'method=PUT');

      // method mismatch on a fixed-method route -> 405 with an Allow header
      res = await fetch(server.base + '/info', { method: 'POST', body: 'x' });
      assert.equal(res.status, 405);
      assert.equal(res.headers.get('allow'), 'GET, HEAD');
      assert.equal(await res.text(), '405 Method Not Allowed');

      // req.json + jsonString: string field with escapes, number token, missing field
      res = await fetch(server.base + '/json', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          a: 'hi "there"\\line\n2',
          n: 42,
          nested: { x: 1 },
          arr: [1, 2],
          user: { name: 'Ada' },
          items: [{ code: 'x1' }, { code: 'x2' }],
        }),
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /application\/json/);
      assert.deepEqual(JSON.parse(await res.text()), {
        a: 'hi "there"\\line\n2',
        n: '42',
        missing: '',
        nested: 'Ada',
        arr: '{"code":"x2"}',
        deep: 'x1',
      });

      // cookies: set, read (first/last, url-decoded), missing, clear
      res = await fetch(server.base + '/set-cookie');
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('set-cookie'), 'sid=abc%20123; Path=/; HttpOnly; SameSite=Lax');
      assert.equal(await res.text(), 'set');

      res = await fetch(server.base + '/get-cookie', { headers: { Cookie: 'other=hello; sid=abc%20123' } });
      assert.equal(await res.text(), 'sid=[abc 123] other=[hello]');
      res = await fetch(server.base + '/get-cookie');
      assert.equal(await res.text(), 'sid=[] other=[]');

      res = await fetch(server.base + '/clear-cookie');
      assert.equal(res.headers.get('set-cookie'), 'sid=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax');
      assert.equal(await res.text(), 'cleared');

      // sessions: server-side state keyed by a signed, expiring BSSID cookie (sid.exp.signature)
      res = await fetch(server.base + '/visit');
      assert.equal(await res.text(), 'visits=1');
      const setCookie = res.headers.get('set-cookie') ?? '';
      const m = /BSSID=([0-9a-f]{32})\.(\d+)\.([0-9a-f]{64})/.exec(setCookie);
      assert.ok(m, `expected a signed BSSID cookie (sid.exp.hmac), got ${JSON.stringify(setCookie)}`);
      assert.match(setCookie, /; Path=\/; HttpOnly; SameSite=Lax/);
      const exp = Number(m![2]);
      const now = Math.floor(Date.now() / 1000);
      assert.ok(exp > now + 80000 && exp <= now + 86400 + 5, `expected ~24h expiry, got exp=${exp} now=${now}`);
      const sid = m![0];
      res = await fetch(server.base + '/visit', { headers: { Cookie: sid } });
      assert.equal(await res.text(), 'visits=2');
      // sliding expiry: a valid session gets a re-signed cookie with a fresh expiry
      assert.match(res.headers.get('set-cookie') ?? '', /^BSSID=[0-9a-f]{32}\.\d+\.[0-9a-f]{64};/);
      res = await fetch(server.base + '/visit', { headers: { Cookie: sid } });
      assert.equal(await res.text(), 'visits=3');
      res = await fetch(server.base + '/visit');
      assert.equal(await res.text(), 'visits=1', 'a different browser session starts fresh');
      // tampering with the sid, expiry or signature is rejected as "no session"
      const parts = sid.split('.');
      const forgedSid = `BSSID=${'0'.repeat(32)}.${parts[1]}.${parts[2]}`;
      res = await fetch(server.base + '/visit', { headers: { Cookie: forgedSid } });
      assert.equal(await res.text(), 'visits=1', 'forged sid must not see the original session');
      const forgedSig = `BSSID=${parts[0]}.${parts[1]}.${parts[2].replace(/[0-9a-f]/, (c) => (c === '0' ? '1' : '0'))}`;
      res = await fetch(server.base + '/visit', { headers: { Cookie: forgedSig } });
      assert.equal(await res.text(), 'visits=1', 'tampered signature must be rejected');
      const extendedExp = `BSSID=${parts[0]}.${Number(parts[1]) + 99999}.${parts[2]}`;
      res = await fetch(server.base + '/visit', { headers: { Cookie: extendedExp } });
      assert.equal(await res.text(), 'visits=1', 'tampered expiry must be rejected');
    } finally {
      await server.stop();
    }
  });
});

test('HTTP end-to-end: notes persist to notes.txt across restarts', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-notes-persist-'));
  try {
    fs.cpSync(NOTES, work, { recursive: true });
    const entry = path.join(work, 'server.bloodscript');
    let server = await startServer(entry, work);
    let res = await fetch(server.base + '/api/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'survives restart' }),
    });
    assert.equal(res.status, 201);
    res = await fetch(server.base + '/api/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'second note' }),
    });
    assert.equal(res.status, 201);
    await server.stop();
    assert.equal(fs.readFileSync(path.join(work, 'notes.txt'), 'utf8'), 'survives restart\nsecond note');

    // Restart on the same directory: the notes are loaded from notes.txt at startup.
    server = await startServer(entry, work);
    try {
      res = await fetch(server.base + '/api/notes');
      assert.deepEqual(JSON.parse(await res.text()), ['survives restart', 'second note']);
      res = await fetch(server.base + '/');
      const html = await res.text();
      assert.match(html, /2 note\(s\)/);
      assert.match(html, /<li>survives restart<\/li>/);
      // session demo route on the example app
      res = await fetch(server.base + '/visits');
      assert.equal(await res.text(), 'Visits in this session: 1');
      const sid = /(BSSID=[^;]+)/.exec(res.headers.get('set-cookie') ?? '')![1];
      res = await fetch(server.base + '/visits', { headers: { Cookie: sid } });
      assert.equal(await res.text(), 'Visits in this session: 2');
    } finally {
      await server.stop();
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('HTTP end-to-end: SQLite database (CRUD, transactions, concurrency, error handling, restart persistence)', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-db-app-'));
  try {
    const entry = path.join(work, 'db.bloodscript');
    fs.writeFileSync(
      entry,
      `dbOpen("app.db");
dbScript("CREATE TABLE IF NOT EXISTS items(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, qty INTEGER NOT NULL)");

function add(): void {
    const name = req.form("name");
    const qty = req.form("qty");
    if (name.trim().length == 0) {
        res.status(400);
        res.json("{\\"error\\": \\"name required\\"}");
        return;
    }
    const n = dbExec("INSERT INTO items(name, qty) VALUES(?, ?)", [name, qty]);
    if (n < 0) {
        res.status(500);
        res.json("{\\"error\\": \\"insert failed\\"}");
        return;
    }
    res.status(201);
    res.json("{\\"changes\\": " + n + "}");
}

function list(): void {
    const rows = dbQuery("SELECT id, name, qty FROM items ORDER BY id", [], { id: 0, name: "", qty: 0 });
    let out = "[";
    let i = 0;
    while (i < rows.length) {
        if (i > 0) {
            out += ", ";
        }
        out += "{\\"id\\": " + rows[i].id + ", \\"name\\": " + jsonString(rows[i].name) + ", \\"qty\\": " + rows[i].qty + "}";
        i++;
    }
    res.json(out + "]");
}

function stats(): void {
    const rows = dbQuery("SELECT COUNT(*) AS n, COALESCE(SUM(qty), 0) AS total FROM items", [], { n: 0, total: 0 });
    const r = rows[0];
    res.json("{\\"count\\": " + r.n + ", \\"total\\": " + r.total + "}");
}

function tx(): void {
    const ok = dbScript("BEGIN IMMEDIATE; INSERT INTO items(name, qty) VALUES('tx-a', 10); INSERT INTO items(name, qty) VALUES('tx-b', 20); COMMIT;");
    const bad = dbScript("BEGIN IMMEDIATE; INSERT INTO items(name, qty) VALUES('tx-roll', 5); INSERT INTO items(name) VALUES('broken'); COMMIT;");
    res.text("ok=" + ok + " bad=" + bad);
}

function brokenSql(): void {
    const n = dbExec("INSERT INTO items(nope) VALUES(?)", ["x"]);
    res.text("n=" + n);
}

function missingTable(): void {
    const rows = dbQuery("SELECT * FROM table_that_does_not_exist", [], { id: 0 });
    res.text("rows=" + rows.length);
}

route("POST", "/items", add);
route("GET", "/items", list);
route("GET", "/stats", stats);
route("POST", "/tx", tx);
route("GET", "/broken", brokenSql);
route("GET", "/missing", missingTable);
listen(8080);
`,
      'utf8',
    );
    let server = await startServer(entry, work);
    try {
      // Retry once on a stale pooled keep-alive socket (undici's pool does not know the server closed it).
      const realFetch = globalThis.fetch;
      const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await realFetch(input, init);
          } catch (err) {
            const code = (err as { cause?: { code?: string }; code?: string })?.cause?.code ?? (err as { code?: string })?.code;
            if (attempt < 2 && (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET')) {
              await sleep(60);
              continue;
            }
            throw err;
          }
        }
      };
      // CRUD + bound parameters
      let res = await fetch(server.base + '/items', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'name=Buy+milk&qty=2' });
      assert.equal(res.status, 201);
      assert.deepEqual(JSON.parse(await res.text()), { changes: 1 });
      res = await fetch(server.base + '/items', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'name=' + encodeURIComponent("eggs'; DROP TABLE items; --") + '&qty=12' });
      assert.equal(res.status, 201);
      assert.deepEqual(JSON.parse(await res.text()), { changes: 1 });
      res = await fetch(server.base + '/items');
      assert.deepEqual(JSON.parse(await res.text()), [
        { id: 1, name: 'Buy milk', qty: 2 },
        { id: 2, name: "eggs'; DROP TABLE items; --", qty: 12 },
      ]);
      res = await fetch(server.base + '/stats');
      assert.deepEqual(JSON.parse(await res.text()), { count: 2, total: 14 });

      // 25 concurrent inserts across workers: every write lands, no lost updates
      const posts = await Promise.all(
        Array.from({ length: 25 }, (_, i) =>
          fetch(server.base + '/items', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `name=c${i}&qty=1` }),
        ),
      );
      for (const p of posts) assert.equal(p.status, 201);
      res = await fetch(server.base + '/items');
      let items = (await res.json()) as Array<{ id: number; name: string; qty: number }>;
      assert.equal(items.length, 27);
      assert.equal(new Set(items.map((x) => x.id)).size, 27);
      res = await fetch(server.base + '/stats');
      assert.deepEqual(JSON.parse(await res.text()), { count: 27, total: 39 });

      // transactions: a committed script persists, a failing script rolls back completely
      res = await fetch(server.base + '/tx', { method: 'POST' });
      assert.equal(await res.text(), 'ok=true bad=false');
      res = await fetch(server.base + '/items');
      items = (await res.json()) as Array<{ id: number; name: string; qty: number }>;
      assert.equal(items.length, 29);
      assert.deepEqual(items.slice(-2).map((x) => [x.name, x.qty]), [['tx-a', 10], ['tx-b', 20]]);
      assert.ok(!items.some((x) => x.name === 'tx-roll'), 'failed transaction must be rolled back');
      res = await fetch(server.base + '/stats');
      assert.deepEqual(JSON.parse(await res.text()), { count: 29, total: 69 });

      // SQL errors are contained: dbExec returns -1, dbQuery returns [], the server keeps serving
      res = await fetch(server.base + '/broken');
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'n=-1');
      res = await fetch(server.base + '/missing');
      assert.equal(await res.text(), 'rows=0');
      res = await fetch(server.base + '/stats');
      assert.deepEqual(JSON.parse(await res.text()), { count: 29, total: 69 });
    } finally {
      await server.stop();
    }
    // restart in the same working directory: rows persisted in app.db
    server = await startServer(entry, work);
    try {
      let res = await fetch(server.base + '/stats');
      assert.deepEqual(JSON.parse(await res.text()), { count: 29, total: 69 });
      res = await fetch(server.base + '/items');
      const items = (await res.json()) as Array<{ name: string }>;
      assert.equal(items.length, 29);
      assert.equal(items[0].name, 'Buy milk');
    } finally {
      await server.stop();
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('HTTP end-to-end: uploads, bytes, password hashing, CSRF, signed sessions, error containment, limits, shutdown', async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-prod-app-'));
  try {
    fs.mkdirSync(path.join(work, 'public'));
    const blob = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255, 10, 13, 0, 80, 78, 71, 13, 10, 26, 10]);
    fs.writeFileSync(path.join(work, 'public', 'blob.bin'), blob);
    fs.writeFileSync(path.join(work, 'public', 'page.html'), '<h1>static page</h1>');
    const entry = path.join(work, 'prod.bloodscript');
    fs.writeFileSync(
      entry,
      `function upload(): void {
    const data = req.file("photo");
    const name = req.fileName("photo");
    const ctype = req.fileType("photo");
    const title = req.form("title");
    if (bytesLen(data) == 0) {
        res.status(400);
        res.text("no file");
        return;
    }
    const saved = fileWriteBytes("upload.bin", data);
    let head = "";
    let i = 0;
    while (i < 4 && i < bytesLen(data)) {
        if (i > 0) {
            head += "-";
        }
        head += bytesAt(data, i);
        i++;
    }
    res.json("{\\"len\\": " + bytesLen(data) + ", \\"name\\": " + jsonString(name) + ", \\"type\\": " + jsonString(ctype) + ", \\"title\\": " + jsonString(title) + ", \\"saved\\": " + saved + ", \\"head\\": " + jsonString(head) + ", \\"b64\\": " + jsonString(bytesBase64(data)) + "}");
}

function download(): void {
    const data = fileReadBytes("upload.bin");
    if (bytesLen(data) == 0) {
        res.status(404);
        res.text("nothing");
        return;
    }
    res.header("X-Name", "upload.bin");
    res.bytes(data, "application/octet-stream");
}

function echoBytes(): void {
    const data = bytesFromText(req.form("text"));
    res.text("len=" + bytesLen(data) + " text=" + bytesToText(data) + " at0=" + bytesAt(data, 0) + " oob=" + bytesAt(data, 99));
}

function pwHash(): void {
    const h = hashPassword(req.form("pw"));
    res.json("{\\"hash\\": " + jsonString(h) + ", \\"ok\\": " + verifyPassword(req.form("pw"), h) + ", \\"bad\\": " + verifyPassword("wrong-password", h) + ", \\"junk\\": " + verifyPassword(req.form("pw"), "not-a-hash") + "}");
}

function csrfForm(): void {
    res.html("<input name=\\"_csrf\\" value=\\"" + csrfToken() + "\\">");
}

function csrfPost(): void {
    res.text("csrf=" + csrfCheck(req.form("_csrf")));
}

function login(): void {
    session.set("user", req.form("user"));
    res.text("logged in as " + session.get("user"));
}

function me(): void {
    res.text("user=" + session.get("user"));
}

function logout(): void {
    session.destroy();
    res.text("bye");
}

function cookieOpts(): void {
    res.cookie("pref", "dark", { secure: true, sameSite: "Strict", maxAge: 3600, path: "/app" });
    res.text("ck");
}

function seeOther(): void {
    res.redirect("/me", 303);
}

function envTest(): void {
    res.text("v=" + env("MY_VAR") + " missing=" + env("NO_SUCH_VAR"));
}

function helper(x: number): number {
    return 100 / x;
}

function crashDiv(): void {
    const v = helper(parseInt(req.query("z")));
    res.text("v=" + v);
}

function crashMod(): void {
    res.text("m=" + (7 % parseInt(req.query("z"))));
}

function crashIndex(): void {
    const xs = [10, 20, 30];
    res.text("v=" + xs[parseInt(req.query("i"))]);
}

function badWrite(): void {
    const xs = [1, 2, 3];
    xs[parseInt(req.query("i"))] = 5;
    res.text("set ok " + xs[0]);
}

function safeIndex(): void {
    const xs = [10, 20, 30];
    xs[1] = 99;
    xs[2] += 1;
    res.text("vals=" + xs[0] + "," + xs[1] + "," + xs[2]);
}

function overflowTest(): void {
    let big = 9223372036854775807;
    big = big + 1;
    res.text("wrapped=" + big);
}

route("POST", "/upload", upload);
route("GET", "/download", download);
route("POST", "/bytes/echo", echoBytes);
route("GET", "/pw", pwHash);
route("POST", "/pw", pwHash);
route("GET", "/csrf/form", csrfForm);
route("POST", "/csrf/post", csrfPost);
route("POST", "/login", login);
route("GET", "/me", me);
route("POST", "/logout", logout);
route("GET", "/cookie/opts", cookieOpts);
route("GET", "/go", seeOther);
route("GET", "/env", envTest);
route("GET", "/crash/div", crashDiv);
route("GET", "/crash/mod", crashMod);
route("GET", "/crash/index", crashIndex);
route("GET", "/badwrite", badWrite);
route("GET", "/safe/index", safeIndex);
route("GET", "/overflow", overflowTest);
static("/files", "public");
listen(8080);
`,
      'utf8',
    );
    const env = { SHUTDOWN_TOKEN: 'shut-tok', MY_VAR: 'hello-env', LOG_REQUESTS: '1', MAX_BODY_BYTES: '4000', READ_TIMEOUT_MS: '1000', IDLE_TIMEOUT_MS: '700' };
    let server = await startServer(entry, work, env);
    try {
      // Retry on a stale pooled keep-alive socket (short IDLE_TIMEOUT_MS + undici's connection pool).
      const realFetch = globalThis.fetch;
      const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        for (let attempt = 0; ; attempt++) {
          try {
            return await realFetch(input, init);
          } catch (err) {
            const code = (err as { cause?: { code?: string }; code?: string })?.cause?.code ?? (err as { code?: string })?.code;
            if (attempt < 2 && (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET')) {
              await sleep(60);
              continue;
            }
            throw err;
          }
        }
      };
      let res: Response;
      let json: any;

      // env() sees the startup snapshot, missing vars are ""
      res = await fetch(server.base + '/env');
      assert.equal(await res.text(), 'v=hello-env missing=');

      // cookie options + custom redirect status
      res = await fetch(server.base + '/cookie/opts');
      assert.equal(res.headers.get('set-cookie'), 'pref=dark; Path=/app; Max-Age=3600; HttpOnly; Secure; SameSite=Strict');
      await res.text();
      res = await fetch(server.base + '/go', { redirect: 'manual' });
      assert.equal(res.status, 303);
      assert.equal(res.headers.get('location'), '/me');
      await res.text();

      // multipart upload (binary file + text field) -> JSON -> stored to disk -> served back as bytes
      const fd = new FormData();
      fd.append('title', 'my photo');
      fd.append('photo', new Blob([blob], { type: 'image/png' }), 'weird name.png');
      res = await fetch(server.base + '/upload', { method: 'POST', body: fd });
      assert.equal(res.status, 200);
      json = await res.json();
      assert.deepEqual(json, {
        len: blob.length,
        name: 'weird name.png',
        type: 'image/png',
        title: 'my photo',
        saved: true,
        head: '0-1-2-250',
        b64: blob.toString('base64'),
      });
      assert.ok(fs.readFileSync(path.join(work, 'upload.bin')).equals(blob), 'upload saved byte-exact on disk');
      res = await fetch(server.base + '/upload', { method: 'POST', body: new FormData() });
      assert.equal(res.status, 400, 'missing file is rejected');
      await res.text();
      res = await fetch(server.base + '/download');
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'application/octet-stream');
      assert.equal(res.headers.get('x-name'), 'upload.bin');
      assert.ok(Buffer.from(await res.arrayBuffer()).equals(blob), 'downloaded bytes equal uploaded bytes');
      res = await fetch(server.base + '/download', { method: 'HEAD' });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-length'), String(blob.length));
      assert.equal(await res.text(), '');

      // static files are served as bytes with MIME types; HEAD works; wrong method is rejected
      res = await fetch(server.base + '/files/blob.bin');
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'application/octet-stream');
      assert.ok(Buffer.from(await res.arrayBuffer()).equals(blob), 'static binary served byte-exact');
      res = await fetch(server.base + '/files/page.html');
      assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
      assert.match(await res.text(), /static page/);
      res = await fetch(server.base + '/files/page.html', { method: 'POST' });
      assert.equal(res.status, 404);
      await res.text();
      res = await fetch(server.base + '/files/page.html', { method: 'HEAD' });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-length'), String('<h1>static page</h1>'.length));
      assert.equal(await res.text(), '');

      // bytes builtins
      res = await fetch(server.base + '/bytes/echo', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'text=hi' });
      assert.equal(await res.text(), 'len=2 text=hi at0=104 oob=-1');

      // password hashing: scrypt$15$8$1$salt$hash, verified against Node's crypto.scryptSync
      res = await fetch(server.base + '/pw', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'pw=secret123' });
      json = await res.json();
      assert.equal(json.ok, true);
      assert.equal(json.bad, false);
      assert.equal(json.junk, false);
      const hp = (json.hash as string).split('$');
      assert.equal(hp.length, 6);
      assert.deepEqual(hp.slice(0, 4), ['scrypt', '15', '8', '1']);
      assert.equal(hp[4].length, 32);
      assert.equal(hp[5].length, 64);
      const nodeScrypt = crypto.scryptSync('secret123', Buffer.from(hp[4], 'hex'), 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString('hex');
      assert.equal(hp[5], nodeScrypt, 'Blood scrypt output matches Node crypto.scryptSync');
      res = await fetch(server.base + '/pw', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'pw=other' });
      json = await res.json();
      assert.equal(json.ok, true, 'fresh salt + hash verify for the new password');
      assert.notEqual(json.hash.split('$')[4], hp[4], 'each hash uses a fresh random salt');

      // CSRF: token bound to the session cookie; wrong/missing token or cookie fails
      res = await fetch(server.base + '/csrf/form');
      let html = await res.text();
      const csrfCookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
      const token = /value="([0-9a-f]{32})"/.exec(html)![1];
      res = await fetch(server.base + '/csrf/post', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: csrfCookie }, body: '_csrf=' + token });
      assert.equal(await res.text(), 'csrf=true');
      res = await fetch(server.base + '/csrf/post', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: csrfCookie }, body: '_csrf=' + '0'.repeat(32) });
      assert.equal(await res.text(), 'csrf=false');
      res = await fetch(server.base + '/csrf/post', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '_csrf=' + token });
      assert.equal(await res.text(), 'csrf=false', 'token from another session is rejected');
      res = await fetch(server.base + '/csrf/form');
      const token2 = /value="([0-9a-f]{32})"/.exec(await res.text())![1];
      assert.notEqual(token, token2, 'each session gets its own CSRF token');

      // login -> session.get sees the value in the same request -> me -> logout destroys the session
      res = await fetch(server.base + '/login', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'user=alice' });
      const loginCookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
      assert.equal(await res.text(), 'logged in as alice');
      res = await fetch(server.base + '/me', { headers: { Cookie: loginCookie } });
      assert.equal(await res.text(), 'user=alice');
      res = await fetch(server.base + '/logout', { method: 'POST', headers: { Cookie: loginCookie } });
      assert.equal(await res.text(), 'bye');
      assert.match(res.headers.get('set-cookie') ?? '', /^BSSID=; Path=\/; Max-Age=0/);
      res = await fetch(server.base + '/me', { headers: { Cookie: loginCookie } });
      assert.equal(await res.text(), 'user=');

      // handler faults become 500 responses (with a log line); the server keeps serving
      res = await fetch(server.base + '/crash/div?z=0');
      assert.equal(res.status, 500);
      assert.equal(await res.text(), '500 Internal Server Error');
      res = await fetch(server.base + '/crash/div?z=4');
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'v=25');
      res = await fetch(server.base + '/crash/mod?z=0');
      assert.equal(res.status, 500);
      await res.text();
      res = await fetch(server.base + '/crash/index?i=5');
      assert.equal(res.status, 500);
      await res.text();
      res = await fetch(server.base + '/crash/index?i=-1');
      assert.equal(res.status, 500);
      await res.text();
      res = await fetch(server.base + '/crash/index?i=1');
      assert.equal(await res.text(), 'v=20');
      res = await fetch(server.base + '/badwrite?i=9');
      assert.equal(res.status, 500);
      await res.text();
      res = await fetch(server.base + '/badwrite?i=2');
      assert.equal(await res.text(), 'set ok 1');
      res = await fetch(server.base + '/safe/index');
      assert.equal(await res.text(), 'vals=10,99,31');
      res = await fetch(server.base + '/overflow');
      assert.equal(await res.text(), 'wrapped=-9223372036854775808');
      res = await fetch(server.base + '/env');
      assert.equal(await res.text(), 'v=hello-env missing=', 'server still healthy after faults');

      // body limit -> 413
      res = await fetch(server.base + '/bytes/echo', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'text=' + 'x'.repeat(5000) });
      assert.equal(res.status, 413);
      assert.equal(await res.text(), '413 Payload Too Large');

      // slowloris: a client that stalls mid-request is disconnected after READ_TIMEOUT_MS (1000 ms)
      {
        const started = Date.now();
        const closed = await new Promise<boolean>((resolve) => {
          const sock = net.connect(server.port, '127.0.0.1', () => sock.write('GET /env HTTP/1.1\r\nHost: x\r\nX-Partial: '));
          sock.on('close', () => resolve(true));
          sock.on('error', () => resolve(true));
          setTimeout(() => { sock.destroy(); resolve(false); }, 3000);
        });
        const ms = Date.now() - started;
        assert.equal(closed, true, 'stalled request should be closed by the server');
        assert.ok(ms >= 800 && ms < 2800, `slow request closed after ${ms} ms`);
      }

      // idle keep-alive: closed after IDLE_TIMEOUT_MS (700 ms)
      {
        const sock = net.connect(server.port, '127.0.0.1');
        await new Promise<void>((resolve) => sock.on('connect', () => resolve()));
        sock.write('GET /env HTTP/1.1\r\nHost: x\r\n\r\n');
        let buf = '';
        await new Promise<void>((resolve) => sock.on('data', (d) => { buf += d.toString('utf8'); if (buf.includes('missing=')) resolve(); }));
        const started = Date.now();
        const closed = await new Promise<boolean>((resolve) => {
          sock.on('close', () => resolve(true));
          setTimeout(() => { sock.destroy(); resolve(false); }, 3000);
        });
        assert.equal(closed, true, 'idle keep-alive connection should be closed');
        assert.ok(Date.now() - started < 2000, 'idle close happens near IDLE_TIMEOUT_MS');
      }

      // server still healthy, then graceful shutdown: wrong token is 404, right token exits with code 0 quickly
      res = await fetch(server.base + '/env');
      assert.equal(res.status, 200);
      await res.text();
      res = await fetch(server.base + '/__shutdown', { method: 'POST', headers: { 'X-Shutdown-Token': 'bad' } });
      assert.equal(res.status, 404);
      await res.text();
      const t0 = Date.now();
      res = await fetch(server.base + '/__shutdown', { method: 'POST', headers: { 'X-Shutdown-Token': 'shut-tok' } });
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'shutting down');
      const code = await server.waitExit(3000);
      assert.equal(code, 0, 'graceful shutdown exits with code 0');
      assert.ok(Date.now() - t0 < 2000, 'shutdown completes within 2 s');
      for (const line of ['[bs] 500 GET /crash/div (division by zero)', '[bs] 500 GET /crash/index (index out of range)', '[bs] GET /safe/index 200', '[bs] POST /__shutdown 404', '[bs] POST /__shutdown 200']) {
        assert.ok(server.stdout().includes(line), `expected log line ${JSON.stringify(line)} in:\n${server.stdout()}`);
      }
    } finally {
      await server.stop();
    }
    // restart: the uploaded file is still on disk, sessions are in-memory only, env snapshot is re-read
    server = await startServer(entry, work, { SHUTDOWN_TOKEN: 'shut-tok', MY_VAR: 'second-run' });
    try {
      let res = await fetch(server.base + '/download');
      assert.ok(Buffer.from(await res.arrayBuffer()).equals(blob), 'uploaded file persisted across restart');
      res = await fetch(server.base + '/env');
      assert.equal(await res.text(), 'v=second-run missing=');
      res = await fetch(server.base + '/__shutdown', { method: 'POST', headers: { 'X-Shutdown-Token': 'shut-tok' } });
      await res.text();
      assert.equal(await server.waitExit(3000), 0);
    } finally {
      await server.stop();
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test('CLI: bloodscript build --target server', async () => {
  await withTempDir((dir) => {
    const out = path.join(dir, 'notes-server.exe');
    const res = spawnSync(process.execPath, [CLI, 'build', NOTES_ENTRY, '--target', 'server', '-o', out], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.ok(fs.existsSync(out), 'expected the server executable to exist');
    assert.ok(fs.statSync(out).size > 100000);
  });
});

test('server mode: bundled modules + Phase 13 language features + throwing handler faults', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-srv-p13-'));
  try {
    fs.writeFileSync(path.join(dir, 'lib.bs'), 'function label(s: string): string {\n  return "[" + s + "]";\n}\n', 'utf8');
    const entry = path.join(dir, 'server.bs');
    fs.writeFileSync(
      entry,
      `import { label } from "./lib.bs";

function failIf(n: number): number {
  if (n < 0) { throw "bad " + n; }
  return n;
}

function infoHandler(): void {
  let id = req.param("id");
  let n = parseInt(id);
  let xs: number[] = [1, 2, 3];
  xs.push(n);
  let doubled = xs.map((x) => x * 2);
  let total = doubled.reduce((a, b) => a + b, 0);
  let m: Map<string, number> = mapNew();
  m.set("total", total);
  let j = JSON.parse("{\\"ok\\":true,\\"n\\":3}");
  let r = jsonNumber(jsonField(j, "n"));
  let desc = "none";
  try {
    let v = failIf(n);
    desc = "ok " + v;
  } catch (e) {
    desc = "caught " + e;
  }
  let labelText = label(desc);
  res.text(labelText + " total=" + (m.get("total") ?? 0) + " r=" + r + " count=" + doubled.length);
}

function boomHandler(): void {
  throw "kaboom";
}

function itemsHandler(): void {
  let out = "";
  let i = 0;
  do {
    i += 1;
    switch (i) {
      case 1: out = out + "a"; break;
      case 2: out = out + "b"; break;
      default: out = out + "z";
    }
  } while (i < 2);
  res.text(out);
}

route("GET", "/info/{id}", infoHandler);
route("GET", "/boom", boomHandler);
route("GET", "/items", itemsHandler);
listen(0);
`,
      'utf8',
    );
    const server = await startServer(entry, dir);
    try {
      let res = await fetch(server.base + '/info/2');
      assert.equal(res.status, 200);
      assert.equal(await res.text(), '[ok 2] total=16 r=3 count=4');
      res = await fetch(server.base + '/info/-1');
      assert.equal(res.status, 200);
      assert.equal(await res.text(), '[caught bad -1] total=10 r=3 count=4');
      res = await fetch(server.base + '/items');
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'ab');
      res = await fetch(server.base + '/boom');
      assert.equal(res.status, 500);
      assert.equal(await res.text(), '500 Internal Server Error');
      assert.ok(server.stdout().includes('[bs] 500 GET /boom (kaboom)'), `expected kaboom log in:\n${server.stdout()}`);
    } finally {
      await server.stop();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
