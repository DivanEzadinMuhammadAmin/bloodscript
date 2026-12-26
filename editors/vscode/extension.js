// Minimal BloodScript LSP client for VS Code (no npm dependencies).
// Spawns `bloodscript lsp` (configurable via the `bloodscript.path` setting) and wires
// diagnostics, formatting, completion and document symbols over stdio JSON-RPC.
'use strict';
const vscode = require('vscode');
const cp = require('node:child_process');

let proc = null;
let shutdownPromise = null;
let buffer = Buffer.alloc(0);
let nextId = 1;
const pending = new Map();

function sendRaw(msg) {
  if (!proc || !proc.stdin || proc.killed) return;
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
  proc.stdin.write(body);
}

function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    sendRaw({ jsonrpc: '2.0', id, method, params });
  });
}

function notify(method, params) {
  sendRaw({ jsonrpc: '2.0', method, params });
}

function toRange(r) {
  return new vscode.Range(r.start.line, r.start.character, r.end.line, r.end.character);
}

function startServer(context) {
  const cfg = vscode.workspace.getConfiguration('bloodscript');
  const command = cfg.get('path') || 'bloodscript';
  const folders = vscode.workspace.workspaceFolders;
  const cwd = folders && folders.length > 0 ? folders[0].uri.fsPath : undefined;
  // On Windows, .cmd/.bat launchers and bare names (resolved via PATH/PATHEXT) need a shell:
  // Node's spawn cannot execute batch files directly.
  const useShell = process.platform === 'win32' && !/\.exe$/i.test(command);
  proc = useShell
    ? cp.spawn(`"${command}" lsp`, { cwd, shell: true, stdio: ['pipe', 'pipe', 'pipe'] })
    : cp.spawn(command, ['lsp'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  proc.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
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
      if (buffer.length < headerEnd + 4 + len) return;
      const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + len).toString('utf8');
      buffer = buffer.subarray(headerEnd + 4 + len);
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        continue;
      }
      handleMessage(msg);
    }
  });
  proc.stderr.on('data', () => {});
  proc.on('error', (err) => {
    vscode.window.showWarningMessage(`BloodScript language server failed to start ("${command} lsp"): ${err.message}`);
  });
  context.subscriptions.push({ dispose: () => { try { proc && proc.kill(); } catch {} } });
  return folders && folders.length > 0 ? folders[0].uri.toString() : null;
}

let diagnostics = null;
let onDiagnostics = null;

function handleMessage(msg) {
  if (msg.id !== undefined && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message || 'LSP error'));
    else p.resolve(msg.result);
    return;
  }
  if (msg.method === 'textDocument/publishDiagnostics' && msg.params) {
    if (onDiagnostics) onDiagnostics(msg.params.uri, msg.params.diagnostics || []);
  }
}

async function activate(context) {
  const rootUri = startServer(context);
  diagnostics = vscode.languages.createDiagnosticCollection('bloodscript');
  context.subscriptions.push(diagnostics);

  onDiagnostics = (uri, diags) => {
    const list = diags.map((d) => {
      const severity = d.severity === 1 ? vscode.DiagnosticSeverity.Error : d.severity === 2 ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information;
      const diag = new vscode.Diagnostic(toRange(d.range), String(d.message || ''), severity);
      diag.source = d.source || 'bloodscript';
      if (d.code !== undefined) diag.code = d.code;
      return diag;
    });
    diagnostics.set(vscode.Uri.parse(uri), list);
  };

  const ready = request('initialize', {
    processId: process.pid,
    rootUri,
    capabilities: {
      textDocument: { synchronization: { didSave: true }, formatting: {}, documentSymbol: {}, completion: {} },
    },
  }).then(() => {
    notify('initialized', {});
  });

  const isBs = (doc) => doc && doc.languageId === 'bloodscript';
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (!isBs(doc)) return;
      ready.then(() => notify('textDocument/didOpen', { textDocument: { uri: doc.uri.toString(), languageId: 'bloodscript', version: doc.version, text: doc.getText() } }));
    }),
    vscode.workspace.onDidChangeTextDocument((ev) => {
      if (!isBs(ev.document)) return;
      ready.then(() => notify('textDocument/didChange', { textDocument: { uri: ev.document.uri.toString(), version: ev.document.version }, contentChanges: [{ text: ev.document.getText() }] }));
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (!isBs(doc)) return;
      notify('textDocument/didSave', { textDocument: { uri: doc.uri.toString() } });
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      if (!isBs(doc)) return;
      notify('textDocument/didClose', { textDocument: { uri: doc.uri.toString() } });
      diagnostics.delete(doc.uri);
    }),
  );

  context.subscriptions.push(
    vscode.languages.registerDocumentFormattingEditProvider(
      { language: 'bloodscript' },
      {
        async provideDocumentFormattingEdits(doc) {
          const edits = await request('textDocument/formatting', { textDocument: { uri: doc.uri.toString() }, options: { tabSize: 4, insertSpaces: true } });
          if (!Array.isArray(edits)) return [];
          return edits.map((e) => vscode.TextEdit.replace(toRange(e.range), e.newText));
        },
      },
    ),
    vscode.languages.registerCompletionItemProvider(
      { language: 'bloodscript' },
      {
        async provideCompletionItems(doc, position) {
          const res = await request('textDocument/completion', { textDocument: { uri: doc.uri.toString() }, position: { line: position.line, character: position.character } });
          const items = (res && res.items) || [];
          const kindNames = { 3: 'Function', 6: 'Variable', 14: 'Keyword', 21: 'Constant', 25: 'TypeParameter' };
          return items.map((it) => {
            const kindKey = kindNames[it.kind];
            const kind = (kindKey && vscode.CompletionItemKind[kindKey]) || vscode.CompletionItemKind.Text;
            const ci = new vscode.CompletionItem(it.label, kind);
            if (it.detail) ci.detail = it.detail;
            return ci;
          });
        },
      },
      '.',
    ),
    vscode.languages.registerDocumentSymbolProvider(
      { language: 'bloodscript' },
      {
        async provideDocumentSymbols(doc) {
          const syms = await request('textDocument/documentSymbol', { textDocument: { uri: doc.uri.toString() } });
          if (!Array.isArray(syms)) return [];
          return syms.map((s) => new vscode.DocumentSymbol(s.name, s.detail || '', s.kind === 12 ? vscode.SymbolKind.Function : vscode.SymbolKind.Constant, toRange(s.range), toRange(s.selectionRange)));
        },
      },
    ),
  );

  // Open documents that already exist when the extension activates.
  ready.then(() => {
    for (const doc of vscode.workspace.textDocuments) {
      if (isBs(doc)) notify('textDocument/didOpen', { textDocument: { uri: doc.uri.toString(), languageId: 'bloodscript', version: doc.version, text: doc.getText() } });
    }
  });
}

function deactivate() {
  if (!proc) return undefined;
  shutdownPromise = request('shutdown', null)
    .catch(() => null)
    .then(() => {
      try {
        notify('exit', null);
      } catch {}
      setTimeout(() => {
        try {
          proc && proc.kill();
        } catch {}
      }, 300);
    });
  return shutdownPromise;
}

module.exports = { activate, deactivate };
