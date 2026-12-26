import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  compileEntry,
  findEntry,
  formatEntryErrors,
  transformHtml,
  type WebBackend,
} from './webbuild.ts';
import { buildWebWasm, WASM_WEB_GLUE } from './webwasm.ts';

export interface DevServerOptions {
  root: string;
  entry?: string;
  port?: number;
  host?: string;
  /** 'js' (default): compile the entry to app.js; 'wasm': build app.wasm on request + JS glue. */
  backend?: WebBackend;
}

export interface DevServer {
  url: string;
  port: number;
  root: string;
  entryPath: string;
  readonly version: number;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.map': 'application/json; charset=utf-8',
};

const NO_STORE = { 'Cache-Control': 'no-store' } as const;

/**
 * Development server for a BloodScript web project:
 *   /                     index.html with the app.js script tag and live-reload snippet injected
 *   /app.js               the entry .bloodscript compiled fresh on every request
 *   /__bloodscript/events Server-Sent Events stream that fires "reload" when project files change
 *   /<file>               static files from the project folder (style.css, images, ...)
 */
export async function startDevServer(options: DevServerOptions): Promise<DevServer> {
  const root = path.resolve(options.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`web project folder not found: ${root}`);
  }
  const entryPath = findEntry(root, options.entry);
  const host = options.host ?? '127.0.0.1';
  const backend: WebBackend = options.backend ?? 'js';

  // WASM backend cache: recompile only when the entry source changed.
  let wasmCachedSrc: string | null = null;
  let wasmCached: { ok: true; wasm: Buffer } | { ok: false; text: string } | null = null;
  const getWasm = (): { ok: true; wasm: Buffer } | { ok: false; text: string } => {
    let src = '';
    try {
      src = fs.readFileSync(entryPath, 'utf8');
    } catch {
      // let buildWebWasm report the read error below
    }
    if (wasmCached && src === wasmCachedSrc) return wasmCached;
    const built = buildWebWasm(entryPath);
    if (built.ok) {
      wasmCached = { ok: true, wasm: built.wasm };
    } else if (built.kind === 'compile') {
      wasmCached = { ok: false, text: formatEntryErrors(entryPath, built.diagnostics) + '\n' };
    } else {
      wasmCached = { ok: false, text: built.message + '\n' };
    }
    wasmCachedSrc = src;
    return wasmCached;
  };

  const sseClients = new Set<http.ServerResponse>();
  let version = 1;
  let reloadTimer: NodeJS.Timeout | null = null;
  const broadcast = (): void => {
    version++;
    for (const client of sseClients) {
      try {
        client.write('data: reload\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  };

  let watcher: fs.FSWatcher | null = null;
  try {
    watcher = fs.watch(root, { recursive: true }, (_event, file) => {
      if (file && String(file).includes('node_modules')) return;
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(broadcast, 60);
    });
    watcher.on('error', () => {});
  } catch {
    watcher = null; // watching is best-effort (live reload disabled if unsupported)
  }

  const handle = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('method not allowed');
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('bad request');
      return;
    }

    if (pathname === '/__bloodscript/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    if (pathname === '/app.js') {
      if (backend === 'wasm') {
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', ...NO_STORE });
        res.end(method === 'HEAD' ? undefined : WASM_WEB_GLUE);
        return;
      }
      const compiled = compileEntry(entryPath, { rootDir: root, entryOut: 'app.js', alwaysRunMain: true });
      if (!compiled.ok) {
        const text = formatEntryErrors(entryPath, compiled.diagnostics) + '\n';
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', ...NO_STORE });
        res.end(method === 'HEAD' ? undefined : text);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', ...NO_STORE });
      res.end(method === 'HEAD' ? undefined : compiled.js);
      return;
    }

    // Imported web modules: /lib/format.js is compiled from lib/format.bloodscript (or .bs).
    if (pathname.endsWith('.js')) {
      const relJs = pathname.replace(/^\/+/, '');
      const relBase = relJs.replace(/\.js$/i, '');
      const moduleFile = [path.join(root, relBase + '.bloodscript'), path.join(root, relBase + '.bs')].find(
        (p) => p.startsWith(root + path.sep) && fs.existsSync(p) && fs.statSync(p).isFile(),
      );
      if (moduleFile) {
        const compiled = compileEntry(moduleFile, { rootDir: root, entryOut: relJs, alwaysRunMain: true });
        if (!compiled.ok) {
          const text = formatEntryErrors(moduleFile, compiled.diagnostics) + '\n';
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', ...NO_STORE });
          res.end(method === 'HEAD' ? undefined : text);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', ...NO_STORE });
        res.end(method === 'HEAD' ? undefined : compiled.js);
        return;
      }
    }

    if (pathname === '/app.wasm' && backend === 'wasm') {
      const built = getWasm();
      if (!built.ok) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', ...NO_STORE });
        res.end(method === 'HEAD' ? undefined : built.text);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/wasm', ...NO_STORE });
      res.end(method === 'HEAD' ? undefined : built.wasm);
      return;
    }

    if (pathname === '/' || pathname === '/index.html') {
      const indexPath = path.join(root, 'index.html');
      if (!fs.existsSync(indexPath)) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('index.html not found');
        return;
      }
      const html = transformHtml(fs.readFileSync(indexPath, 'utf8'), { liveReload: true });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE });
      res.end(method === 'HEAD' ? undefined : html);
      return;
    }

    const filePath = path.resolve(root, '.' + pathname);
    if (filePath !== root && !filePath.startsWith(root + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('forbidden');
      return;
    }
    if (filePath === entryPath || /\.(bloodscript|bs)$/i.test(filePath) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream', ...NO_STORE });
    if (method === 'HEAD') {
      res.end();
      return;
    }
    fs.createReadStream(filePath).pipe(res);
  };

  const server = http.createServer((req, res) => {
    try {
      handle(req, res);
    } catch (err) {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('internal error: ' + (err as Error).message);
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 4321, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : (options.port ?? 4321);

  return {
    url: `http://${host}:${port}`,
    port,
    root,
    entryPath,
    get version() {
      return version;
    },
    close: async () => {
      if (reloadTimer) clearTimeout(reloadTimer);
      if (watcher) {
        try {
          watcher.close();
        } catch {
          // ignore
        }
      }
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
