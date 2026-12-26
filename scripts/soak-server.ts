// Server soak test: builds a small BloodScript HTTP server with Blood, then drives sustained
// keep-alive traffic (mixed 200/500 routes) and reports latency percentiles and failures.
// Usage: node scripts/soak-server.ts [--requests N] [--concurrency C]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { compileServer } from '../src/compiler.ts';
import { serverPackageManifest } from '../src/codegen_server.ts';
import { bloodSpawn, childEnv } from '../src/toolchain.ts';

function argValue(name: string, fallback: number): number {
  const i = process.argv.indexOf(name);
  if (i < 0 || i + 1 >= process.argv.length) return fallback;
  const v = Number(process.argv[i + 1]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
}

const REQUESTS = argValue('--requests', 1000);
const CONCURRENCY = argValue('--concurrency', 16);

const SERVER_SRC = `function ok(): void { res.text("ok"); }
function data(): void { res.json("{\\"n\\": 42, \\"ok\\": true}"); }
function fault(): void {
  let z = 0;
  let x = 10 / z;
  res.text("x=" + x);
}
route("GET", "/ok", ok);
route("GET", "/data", data);
route("GET", "/fault", fault);
listen(0);
`;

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

async function main(): Promise<void> {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bloodscript-soak-'));
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const compiled = compileServer(SERVER_SRC, work);
    fs.writeFileSync(path.join(work, 'package.blood'), serverPackageManifest(compiled.usesDb), 'utf8');
    fs.writeFileSync(path.join(work, 'main.blood'), compiled.blood, 'utf8');
    const exe = path.join(work, process.platform === 'win32' ? 'soak.exe' : 'soak');
    const build = bloodSpawn(['build', 'bs_script.main', '-o', exe], work);
    if (build.status !== 0) {
      console.error(build.stdout + build.stderr);
      process.exitCode = 1;
      return;
    }
    const port = await freePort();
    child = spawn(exe, [], { cwd: work, env: { ...childEnv(), PORT: String(port), LOG_REQUESTS: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let ready = false;
    const probe = (): Promise<boolean> =>
      new Promise((resolve) => {
        const req = http.get({ host: '127.0.0.1', port, path: '/ok', agent: false, headers: { Connection: 'close' } }, (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode === 200));
        });
        req.on('error', () => resolve(false));
      });
    for (let i = 0; i < 120 && !ready; i++) {
      ready = await probe();
      if (!ready) await sleep(50);
    }
    if (!ready) throw new Error('soak server did not become ready');
    const base = `http://127.0.0.1:${port}`;

    const agent = new http.Agent({ keepAlive: true, maxSockets: CONCURRENCY });
    const routes: { path: string; status: number }[] = [
      { path: '/ok', status: 200 },
      { path: '/data', status: 200 },
      { path: '/fault', status: 500 },
    ];
    const latencies: number[] = new Array(REQUESTS);
    const statusCounts = new Map<number, number>();
    let failures = 0;
    const started = Date.now();
    let next = 0;
    const one = (index: number): Promise<void> =>
      new Promise((resolve) => {
        const route = routes[index % routes.length];
        const t0 = process.hrtime.bigint();
        const req = http.request(`${base}${route.path}`, { agent, method: 'GET' }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (d) => (body += d));
          res.on('end', () => {
            latencies[index] = Number(process.hrtime.bigint() - t0) / 1e6;
            statusCounts.set(res.statusCode ?? 0, (statusCounts.get(res.statusCode ?? 0) ?? 0) + 1);
            if (res.statusCode !== route.status) failures++;
            if (route.path === '/ok' && body !== 'ok') failures++;
            if (route.path === '/data' && body !== '{"n": 42, "ok": true}') failures++;
            resolve();
          });
        });
        req.on('error', () => {
          failures++;
          latencies[index] = Number(process.hrtime.bigint() - t0) / 1e6;
          resolve();
        });
        req.end();
      });
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next++;
        if (index >= REQUESTS) return;
        await one(index);
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
    const elapsed = Date.now() - started;
    agent.destroy();
    const sorted = [...latencies].filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    const pct = (p: number): number => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))] ?? 0;
    const statuses = [...statusCounts.entries()].sort(([a], [b]) => a - b).map(([k, v]) => `${k}:${v}`).join(' ');
    console.log(`soak: ${REQUESTS} requests, concurrency ${CONCURRENCY}, ${elapsed} ms, ${Math.round((REQUESTS / elapsed) * 1000)} req/s`);
    console.log(`status counts: ${statuses}; failures: ${failures}`);
    console.log(`latency ms: p50 ${pct(0.5).toFixed(1)}, p95 ${pct(0.95).toFixed(1)}, p99 ${pct(0.99).toFixed(1)}, max ${(sorted[sorted.length - 1] ?? 0).toFixed(1)}`);
    if (failures > 0) process.exitCode = 1;
  } finally {
    if (child && child.exitCode === null) child.kill();
    await sleep(150);
    try {
      fs.rmSync(work, { recursive: true, force: true });
    } catch {
      // best effort cleanup
    }
  }
}

await main();
