// Phase 7/8 benchmark: BloodScript server mode (native Blood binary) vs Node.js http vs PHP built-in server.
// All three answer with `Connection: close` (one request per TCP connection) on the same machine.
// Usage: node scripts/bench-server.ts   (PHP column appears when `php` is on PATH)
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { compileServer } from '../src/compiler.ts';
import { bloodSpawn, childEnv } from '../src/toolchain.ts';

const DURATION_MS = 1500;

const SERVER_SRC = `function text(): void {
    res.text("hello world");
}

function home(): void {
    const body = render("views/bench.html", { title: "Bench", value: 42 });
    res.html(body);
}

route("GET", "/text", text);
route("GET", "/", home);
listen(8080);
`;

const TEMPLATE = '<!doctype html><html><head><title>{{ title }}</title></head><body><h1>{{ title }}</h1><p>{{ value }}</p></body></html>';
const NODE_BODY = TEMPLATE.replace('{{ title }}', 'Bench').replace('{{ value }}', '42');

const NODE_SERVER_SCRIPT = `const http = require('node:http');
const port = Number(process.env.PORT);
const body = ${JSON.stringify(NODE_BODY)};
http.createServer((req, res) => {
  res.setHeader('Connection', 'close');
  if (req.url === '/text') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('hello world'); }
  else { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(body); }
}).listen(port, '127.0.0.1');
`;

const PHP_ROUTER = `<?php
$path = parse_url($_SERVER["REQUEST_URI"], PHP_URL_PATH);
header("Connection: close");
if ($path === "/text") {
    header("Content-Type: text/plain; charset=utf-8");
    echo "hello world";
} else {
    header("Content-Type: text/html; charset=utf-8");
    echo ${JSON.stringify(NODE_BODY)};
}
`;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      const port = typeof a === 'object' && a ? a.port : 0;
      s.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface LoadResult {
  rps: number;
  requests: number;
  errors: number;
}

function load(port: number, pathName: string, concurrency: number, durationMs: number, keepAlive: boolean): Promise<LoadResult> {
  return new Promise((resolve) => {
    let done = 0;
    let errors = 0;
    const deadline = Date.now() + durationMs;
    let active = 0;
    const agent = keepAlive ? new http.Agent({ keepAlive: true, maxSockets: concurrency }) : false;
    const finishIfDone = (): void => {
      if (active === 0) {
        if (agent) agent.destroy();
        resolve({ rps: Math.round((done / durationMs) * 1000), requests: done, errors });
      }
    };
    const next = (): void => {
      if (Date.now() >= deadline) {
        active--;
        finishIfDone();
        return;
      }
      const req = http.get(
        { host: '127.0.0.1', port, path: pathName, agent, headers: keepAlive ? {} : { Connection: 'close' } },
        (res) => {
          res.resume();
          res.on('end', () => {
            done++;
            next();
          });
        },
      );
      req.on('error', () => {
        errors++;
        next();
      });
    };
    for (let i = 0; i < concurrency; i++) {
      active++;
      next();
    }
  });
}

async function waitReady(port: number, child: ReturnType<typeof spawn>): Promise<number> {
  const t0 = performance.now();
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server on port ${port} exited early (code ${child.exitCode})`);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/text`);
      if (r.ok) {
        await r.text();
        return performance.now() - t0;
      }
    } catch {
      // not listening yet
    }
    await sleep(5);
  }
}

interface Target {
  name: string;
  port: number;
  startupMs: number;
}

async function main(): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-bench-'));
  const children: Array<ReturnType<typeof spawn>> = [];
  try {
    fs.mkdirSync(path.join(dir, 'views'));
    fs.writeFileSync(path.join(dir, 'views', 'bench.html'), TEMPLATE, 'utf8');
    fs.writeFileSync(path.join(dir, 'server.bloodscript'), SERVER_SRC, 'utf8');
    const compiled = compileServer(SERVER_SRC, dir);
    fs.writeFileSync(path.join(dir, 'package.blood'), 'Package {\n    name: "bs_app"\n    src: "."\n    entry: "bs_script.main"\n}\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'main.blood'), compiled.blood, 'utf8');
    const exe = path.join(dir, process.platform === 'win32' ? 'bench.exe' : 'bench');
    const build = bloodSpawn(['build', 'bs_script.main', '-o', exe], dir);
    if (build.status !== 0) throw new Error(`blood build failed:\n${build.stdout}${build.stderr}`);

    const targets: Target[] = [];

    // ---- BloodScript server
    {
      const port = await freePort();
      const child = spawn(exe, [], { cwd: dir, env: { ...childEnv(), PORT: String(port) }, stdio: 'ignore' });
      children.push(child);
      targets.push({ name: 'BloodScript (native)', port, startupMs: await waitReady(port, child) });
    }

    // ---- Node server (own process)
    {
      const port = await freePort();
      const nodeScript = path.join(dir, 'node-server.cjs');
      fs.writeFileSync(nodeScript, NODE_SERVER_SCRIPT, 'utf8');
      const child = spawn(process.execPath, [nodeScript], { cwd: dir, env: { ...process.env, PORT: String(port) }, stdio: 'ignore' });
      children.push(child);
      targets.push({ name: 'Node.js http', port, startupMs: await waitReady(port, child) });
    }

    // ---- PHP built-in server (optional)
    const hasPhp = !spawnSync('php', ['-v'], { encoding: 'utf8' }).error;
    if (hasPhp) {
      const port = await freePort();
      const router = path.join(dir, 'router.php');
      fs.writeFileSync(router, PHP_ROUTER, 'utf8');
      const child = spawn('php', ['-d', 'display_errors=0', '-d', 'opcache.enable=1', '-S', `127.0.0.1:${port}`, 'router.php'], {
        cwd: dir,
        stdio: 'ignore',
      });
      children.push(child);
      targets.push({ name: 'PHP built-in server', port, startupMs: await waitReady(port, child) });
    }

    console.log(`BloodScript server binary: ${fs.statSync(exe).size} bytes`);
    console.log('Cold start to first response: ' + targets.map((t) => `${t.name.split(' ')[0]} ${t.startupMs.toFixed(1)} ms`).join('   '));
    if (hasPhp) {
      const v = spawnSync('php', ['-v'], { encoding: 'utf8' }).stdout.split('\n')[0];
      console.log(`PHP: ${v} (built-in development server, not PHP-FPM)`);
    }
    console.log('');
    console.log(`Throughput KEEP-ALIVE (requests/sec over pooled connections, ${DURATION_MS / 1000} s per run):`);
    console.log('endpoint           conc  ' + targets.map((t) => t.name.padStart(22)).join('  '));
    for (const [label, p] of [['GET /text', '/text'], ['GET / (template)', '/']] as const) {
      for (const c of [1, 16]) {
        const cols: string[] = [];
        for (const t of targets) {
          const r = await load(t.port, p, c, DURATION_MS, true);
          cols.push(`${String(r.rps).padStart(8)} req/s (${r.errors} err)`.padStart(22));
        }
        console.log(`${label.padEnd(18)} ${String(c).padEnd(5)} ${cols.join('  ')}`);
      }
    }
    console.log('');
    console.log(`Throughput CONNECTION: CLOSE (one request per TCP connection, ${DURATION_MS / 1000} s per run):`);
    console.log('endpoint           conc  ' + targets.map((t) => t.name.padStart(22)).join('  '));
    for (const [label, p] of [['GET /text', '/text'], ['GET / (template)', '/']] as const) {
      const cols: string[] = [];
      for (const t of targets) {
        const r = await load(t.port, p, 8, DURATION_MS, false);
        cols.push(`${String(r.rps).padStart(8)} req/s (${r.errors} err)`.padStart(22));
      }
      console.log(`${label.padEnd(18)} ${'8'.padEnd(5)} ${cols.join('  ')}`);
    }
  } finally {
    for (const c of children) {
      try {
        c.kill();
      } catch {
        // ignore
      }
    }
    await sleep(200);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

await main();
