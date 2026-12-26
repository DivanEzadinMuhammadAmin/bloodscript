// Minimal Language Server Protocol implementation over stdio (no dependencies).
// Features: live diagnostics (compile errors + lint warnings, unsaved buffers + imports),
// document formatting, document symbols, keyword/builtin/user-symbol completion.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CompileError } from './diagnostics.ts';
import { diagnoseFile } from './compiler.ts';
import { formatSource } from './formatter.ts';
import { collectDocs } from './docgen.ts';
import { lintSource } from './linter.ts';
import { parse } from './parser.ts';
import { check } from './checker.ts';

interface RpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: any;
  result?: any;
  error?: any;
}

interface OpenDoc {
  uri: string;
  file: string | null;
  text: string;
}

const KEYWORDS = [
  'let', 'const', 'function', 'if', 'else', 'while', 'for', 'of', 'switch', 'case', 'default', 'do', 'break', 'continue',
  'try', 'catch', 'throw', 'return', 'true', 'false', 'null', 'import', 'from', 'as', 'async', 'await',
];
const TYPES = ['number', 'float', 'string', 'boolean', 'void', 'bytes', 'Json', 'Map', 'Set', 'Promise', 'Event', 'Element'];
const BUILTINS = [
  'console', 'Math', 'JSON', 'dom', 'req', 'res', 'session', 'route', 'listen', 'static', 'render',
  'parseInt', 'parseFloat', 'jsonString', 'mapNew', 'setNew', 'nowMs', 'dateText', 'test', 'assert', 'assertEq',
  'jsonText', 'jsonNumber', 'jsonBool', 'jsonLength', 'jsonAt', 'jsonField', 'jsonHas', 'jsonKeys', 'jsonIsNull',
  'fetch', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
];

export function runLsp(input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<number> {
  const docs = new Map<string, OpenDoc>();
  let buffer = Buffer.alloc(0);
  let shutdownRequested = false;
  let finished = false;
  let resolveDone: (code: number) => void;
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });
  const finish = (code: number): void => {
    if (finished) return;
    finished = true;
    resolveDone(code);
  };

  const send = (msg: RpcMessage): void => {
    if (finished) return;
    const body = Buffer.from(JSON.stringify(msg), 'utf8');
    output.write(`Content-Length: ${body.length}\r\n\r\n`);
    output.write(body);
  };
  const respond = (id: number | string | null | undefined, result: unknown): void => {
    if (id === undefined || id === null) return;
    send({ jsonrpc: '2.0', id, result });
  };
  const respondError = (id: number | string | null | undefined, code: number, message: string): void => {
    if (id === undefined || id === null) return;
    send({ jsonrpc: '2.0', id, error: { code, message } });
  };

  const uriToFile = (uri: string): string | null => {
    try {
      if (uri.startsWith('file://')) return path.resolve(fileURLToPath(uri));
    } catch {
      // fall through
    }
    return null;
  };
  const fileToUri = (file: string): string => pathToFileURL(file).href;
  const getText = (uri: string): string | undefined => {
    const open = docs.get(uri);
    if (open) return open.text;
    const file = uriToFile(uri);
    if (file) {
      try {
        return fs.readFileSync(file, 'utf8');
      } catch {
        return undefined;
      }
    }
    return undefined;
  };
  const overlayFor = (abs: string): string | undefined => {
    const target = path.resolve(abs);
    for (const d of docs.values()) {
      if (d.file && path.resolve(d.file) === target) return d.text;
    }
    return undefined;
  };
  const clampPos = (text: string, line0: number, char0: number): { line: number; character: number } => {
    const lines = text.split(/\r?\n/);
    const line = Math.max(0, Math.min(lines.length - 1, line0));
    const character = Math.max(0, Math.min(lines[line].length, char0));
    return { line, character };
  };
  const toLspRange = (text: string, line: number, col: number): { start: { line: number; character: number }; end: { line: number; character: number } } => {
    const start = clampPos(text, line - 1, col - 1);
    const end = clampPos(text, line - 1, col);
    return { start, end };
  };

  // Diagnostics from one open document may point at other files (e.g. a .bhtml page referenced by
  // server.bloodscript); remember which foreign URIs we published so stale ones can be cleared.
  const foreignPublished = new Map<string, Set<string>>();
  const clearForeign = (sourceUri: string, keep?: Set<string>): void => {
    const old = foreignPublished.get(sourceUri);
    if (!old) return;
    for (const target of old) {
      if (keep && keep.has(target)) continue;
      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: target, diagnostics: [] } });
    }
    if (keep && keep.size > 0) foreignPublished.set(sourceUri, keep);
    else foreignPublished.delete(sourceUri);
  };

  const publishDiagnostics = (uri: string): void => {
    const open = docs.get(uri);
    if (!open) {
      clearForeign(uri);
      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: [] } });
      return;
    }
    let diags;
    if (open.file) {
      diags = diagnoseFile(open.file, { overlay: overlayFor, lint: true });
    } else {
      // Untitled buffer: parse + check single source, plus lint.
      diags = [];
      try {
        for (const d of lintSource(open.text)) diags.push({ line: d.line, col: d.col, severity: 'warning', message: d.message, code: d.rule });
      } catch {
        // checked below
      }
      try {
        check(parse(open.text));
      } catch (e) {
        if (e instanceof CompileError) {
          for (const d of e.diagnostics) diags.push({ line: d.line, col: d.col, severity: 'error', message: d.message });
        }
      }
    }
    interface DiagGroup {
      uri: string;
      text: string;
      list: unknown[];
      seen: Set<string>;
    }
    const own: DiagGroup = { uri, text: open.text, list: [], seen: new Set() };
    const groups = new Map<string, DiagGroup>([[uri, own]]);
    for (const d of diags) {
      let group = own;
      if (d.file) {
        const targetAbs = path.resolve(d.file);
        if (!open.file || targetAbs.toLowerCase() !== path.resolve(open.file).toLowerCase()) {
          const targetUri = fileToUri(targetAbs);
          let g = groups.get(targetUri);
          if (!g) {
            let targetText = overlayFor(targetAbs) ?? '';
            if (targetText.length === 0) {
              try {
                targetText = fs.existsSync(targetAbs) ? fs.readFileSync(targetAbs, 'utf8') : '';
              } catch {
                targetText = '';
              }
            }
            g = { uri: targetUri, text: targetText, list: [], seen: new Set() };
            groups.set(targetUri, g);
          }
          group = g;
        }
      }
      const key = `${d.line}:${d.col}:${d.severity}:${d.message}`;
      if (group.seen.has(key)) continue;
      group.seen.add(key);
      group.list.push({
        range: toLspRange(group.text, d.line, d.col),
        severity: d.severity === 'error' ? 1 : 2,
        source: 'bloodscript',
        code: d.code ?? (d.severity === 'error' ? 'compile' : 'lint'),
        message: d.message,
      });
    }
    const foreign = new Set<string>();
    for (const g of groups.values()) {
      send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: g.uri, diagnostics: g.list } });
      if (g !== own) foreign.add(g.uri);
    }
    clearForeign(uri, foreign);
    if (foreign.size > 0) foreignPublished.set(uri, foreign);
  };

  const symbolsFor = (text: string): any[] => {
    let items;
    try {
      items = collectDocs(text);
    } catch {
      return [];
    }
    const lines = text.split(/\r?\n/);
    return items.map((it) => {
      const lineIdx = Math.max(0, Math.min(lines.length - 1, it.line - 1));
      const lineText = lines[lineIdx] ?? '';
      const startChar = Math.max(0, lineText.search(/\S|$/));
      const endChar = lineText.length;
      const range = { start: { line: lineIdx, character: 0 }, end: { line: lineIdx, character: endChar } };
      const selectionRange = { start: { line: lineIdx, character: startChar }, end: { line: lineIdx, character: endChar } };
      return {
        name: it.name,
        detail: it.signature,
        kind: it.kind === 'function' ? 12 : 14,
        range,
        selectionRange,
      };
    });
  };

  const completionItems = (uri: string): any[] => {
    const items: any[] = [];
    const add = (label: string, kind: number, detail?: string): void => {
      items.push({ label, kind, ...(detail ? { detail } : {}) });
    };
    for (const k of KEYWORDS) add(k, 14, 'keyword');
    for (const k of TYPES) add(k, 25, 'type');
    for (const k of BUILTINS) add(k, 3, 'builtin');
    const text = getText(uri);
    if (text !== undefined) {
      try {
        for (const it of collectDocs(text)) add(it.name, it.kind === 'function' ? 3 : 21, it.signature);
      } catch {
        // ignore parse errors for completion
      }
    }
    return items;
  };

  const handle = (msg: RpcMessage): void => {
    const method = msg.method;
    if (!method) return;
    const params = msg.params ?? {};
    switch (method) {
      case 'initialize':
        respond(msg.id, {
          capabilities: {
            textDocumentSync: 1,
            completionProvider: { triggerCharacters: ['.'] },
            documentSymbolProvider: true,
            documentFormattingProvider: true,
          },
          serverInfo: { name: 'bloodscript-lsp', version: '0.1.0' },
        });
        return;
      case 'initialized':
        return;
      case 'shutdown':
        shutdownRequested = true;
        respond(msg.id, null);
        return;
      case 'exit':
        finish(shutdownRequested ? 0 : 1);
        return;
      case 'textDocument/didOpen': {
        const td = params.textDocument;
        if (!td || typeof td.uri !== 'string') return;
        docs.set(td.uri, { uri: td.uri, file: uriToFile(td.uri), text: typeof td.text === 'string' ? td.text : '' });
        publishDiagnostics(td.uri);
        // Re-publish other open files since imports may have changed.
        for (const uri of docs.keys()) if (uri !== td.uri) publishDiagnostics(uri);
        return;
      }
      case 'textDocument/didChange': {
        const td = params.textDocument;
        if (!td || typeof td.uri !== 'string') return;
        const changes = Array.isArray(params.contentChanges) ? params.contentChanges : [];
        const open = docs.get(td.uri);
        if (!open) return;
        if (changes.length > 0) {
          const last = changes[changes.length - 1];
          if (typeof last.text === 'string') open.text = last.text;
        }
        publishDiagnostics(td.uri);
        return;
      }
      case 'textDocument/didSave': {
        const td = params.textDocument;
        if (!td || typeof td.uri !== 'string') return;
        const open = docs.get(td.uri);
        if (open && typeof params.text === 'string') open.text = params.text;
        publishDiagnostics(td.uri);
        return;
      }
      case 'textDocument/didClose': {
        const td = params.textDocument;
        if (!td || typeof td.uri !== 'string') return;
        docs.delete(td.uri);
        clearForeign(td.uri);
        send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: td.uri, diagnostics: [] } });
        return;
      }
      case 'textDocument/formatting': {
        const uri = params.textDocument?.uri;
        const text = typeof uri === 'string' ? getText(uri) : undefined;
        if (text === undefined) {
          respond(msg.id, null);
          return;
        }
        try {
          const formatted = formatSource(text);
          const lines = text.split(/\r?\n/);
          const endLine = lines.length - 1;
          const endChar = lines[lines.length - 1].length;
          respond(msg.id, [
            {
              range: { start: { line: 0, character: 0 }, end: { line: endLine, character: endChar } },
              newText: formatted,
            },
          ]);
        } catch (e) {
          if (e instanceof CompileError) respond(msg.id, null);
          else respondError(msg.id, -32603, `format failed: ${(e as Error).message}`);
        }
        return;
      }
      case 'textDocument/documentSymbol': {
        const uri = params.textDocument?.uri;
        const text = typeof uri === 'string' ? getText(uri) : undefined;
        respond(msg.id, text === undefined ? [] : symbolsFor(text));
        return;
      }
      case 'textDocument/completion': {
        const uri = params.textDocument?.uri;
        respond(msg.id, { isIncomplete: false, items: typeof uri === 'string' ? completionItems(uri) : [] });
        return;
      }
      case '$/cancelRequest':
      case '$/setTrace':
      case 'workspace/didChangeConfiguration':
        return;
      default:
        if (msg.id !== undefined && msg.id !== null) respondError(msg.id, -32601, `method not found: ${method}`);
    }
  };

  const processBuffer = (): void => {
    for (;;) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const header = buffer.subarray(0, headerEnd).toString('ascii');
      const m = /content-length:\s*(\d+)/i.exec(header);
      if (!m) {
        buffer = buffer.subarray(headerEnd + 4);
        continue;
      }
      const len = Number(m[1]);
      const bodyStart = headerEnd + 4;
      if (buffer.length < bodyStart + len) return;
      const body = buffer.subarray(bodyStart, bodyStart + len).toString('utf8');
      buffer = buffer.subarray(bodyStart + len);
      let msg: RpcMessage;
      try {
        msg = JSON.parse(body) as RpcMessage;
      } catch {
        continue;
      }
      handle(msg);
      if (finished) return;
    }
  };

  input.on('data', (chunk: Buffer | string) => {
    if (finished) return;
    buffer = Buffer.concat([buffer, typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk]);
    processBuffer();
  });
  input.on('end', () => finish(0));
  input.on('error', () => finish(1));
  (input as NodeJS.ReadStream).resume?.();
  return done;
}
