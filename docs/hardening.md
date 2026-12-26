# Hardening, LSP/REPL and Platforms (Phase 15)

Phase 15 hardens the compiler/runtime with deterministic fuzzing and property tests, adds an interactive REPL and a Language Server Protocol server, upgrades the VS Code extension to a real LSP client, verifies the Node-side suites on Linux (WSL Ubuntu), and adds a server soak script.

## `bloodscript lsp` — stdio language server

No dependencies; speaks JSON-RPC 2.0 with `Content-Length` framing (LSP 3.17 subset).

```powershell
bloodscript lsp   # normally started automatically by editors/vscode/extension.js
```

Capabilities advertised in `initialize`:

- `textDocumentSync: 1` — full document sync (`didOpen`, `didChange`, `didSave`, `didClose`).
- `documentFormattingProvider` — `textDocument/formatting` returns a full-document edit produced by `formatSource` (`bloodscript fmt` style). Invalid syntax returns `null`.
- `documentSymbolProvider` — top-level `function` and `const` symbols (from `collectDocs`).
- `completionProvider` (trigger `.`) — keywords, built-in types, built-ins (`console`, `Math`, `JSON`, `req`, `res`, `mapNew`, `assertEq`, `json*`, …) and top-level names in the current file.

Diagnostics (`textDocument/publishDiagnostics`) come from `diagnoseFile` in `src/compiler.ts`: bundling + type checking errors (severity 1, code `compile`) plus lint warnings from `lintSource` (severity 2, code = rule id). Open buffers are passed as an overlay to the bundler/checker, so unsaved edits are diagnosed, including edits to imported modules (export resolution uses the overlay). Diagnostics are recomputed on open/change/save/close. Mode selection: `// @server` or server builtins (`req`/`res`/`session`/`db*`/`route`/...) check in server mode; a web entry next to `index.html`, web APIs (`dom.*`, timers, storage, `fetch`, `Event`/`Element`, `async`/`await`) or `// @web` check in web mode; user-defined functions named like builtins (for example `render()`) do not trigger the server heuristic; everything else is strict mode.

Limits: no hover/go-to-definition/rename/semantic tokens/code actions; errors inside an imported module are reported at that module's line/column but published against the requesting file's URI with the module name prefixed in the message; completions are not context-filtered; `shutdown`/`exit` are supported with exit code 0 after a clean shutdown (1 otherwise).

## `bloodscript repl` — interactive session

```powershell
bloodscript repl
bs> let x = 2
bs> x + 3
5
bs> function twice(n: number): number { return n * 2; }
bs> twice(x)
4
bs> :exit
```

- Line-oriented REPL backed by the JavaScript backend and Node's `vm` module: declarations, functions, top-level mutations and stored closures persist across inputs (globals are `var` bindings in a persistent VM context; checker declaration ids are migrated when adding functions shifts them).
- A single new expression of a printable type (`number`, `float`, `string`, `boolean`) prints its value (wrapped in `console.log`); assignments/updates and void calls execute silently; other expressions (arrays, objects, optionals) execute without printing.
- Commands: `:help`, `:reset` (new context + empty transcript), `:exit` / `:quit`; `Ctrl+C`/EOF end the session. Prompt/banner are only shown on an interactive TTY, so piping lines works for scripts/tests.
- Errors: compile errors print `error: <message>` (the input is not added to the session); runtime errors print `runtime error: <message>` and roll back the transcript for that input (side effects that already happened remain).
- Limits: strict-mode rules apply (top-level variables are not visible inside functions defined in the REPL, imports are rejected, web/server built-ins are unavailable); the native Blood backend is not used (JS semantics: numbers are doubles); no multi-line continuation/editing/history persistence yet.

## Editor extension (`editors/vscode`)

`extension.js` is a dependency-free VS Code LSP client: it spawns `bloodscript lsp` (configurable with the `bloodscript.path` setting), sends didOpen/didChange/didSave/didClose for `bloodscript` documents, maps `publishDiagnostics` to a diagnostic collection, and registers formatting (`TextEdit`), completion and document-symbol providers. Syntax highlighting/configuration/snippets remain from Phase 14. `node --check editors/vscode/extension.js` and JSON validation are part of the hardening tests.

## Fuzzing and property tests (`tests/hardening.test.ts`)

Deterministic seeded fuzzing (no external fuzzer dependencies):

- **Parser/checker fuzz:** 250 random token streams (keywords, identifiers, punctuation, types, operators, invalid characters) — `parse`/`check` may only throw `CompileError`, never internal JS errors; parsed inputs must also format idempotently.
- **Truncation fuzz:** every prefix of a feature-rich program (functions, switch, optionals, Map, arrays, try/catch, callbacks) parses/checks with `CompileError` only.
- **Formatter property:** 4 canonical programs × 12 random whitespace perturbations (spaces/tabs/newlines between all tokens) — `formatSource(perturbed) === formatSource(base)`, idempotent, and the lexer token stream is unchanged.
- **JSON fuzz parity:** 30 seeded valid JSON values (strings with quotes/backslashes/newlines/control chars/`\b`/`\f`/BMP unicode, ints, quarter-fraction floats, bools, null, nested arrays/objects with unsorted keys) + 21 malformed texts; the same program (`JSON.parse` → `JSON.stringify` + `jsonIsNull`) is built and run on Blood and JS, and both must equal the expected JS-canonical output. This caught and fixed `\b`/`\f` escaping in the Blood JSON string writers (`bsw_json_string` and `bs_json_str`).

## Server soak (`npm run soak:server` / `scripts/soak-server.ts`)

Builds a small server with Blood (routes `/ok` 200 text, `/data` 200 JSON, `/fault` 500 via guarded division by zero), starts it on a free port, and drives keep-alive traffic through Node's `http.Agent` with configurable `--requests` and `--concurrency`, verifying status codes and bodies and reporting latency percentiles.

Measured on this machine (Windows, 2026-12-25, synthetic localhost):

```
node scripts/soak-server.ts --requests 1500 --concurrency 16
soak: 1500 requests, concurrency 16, 211 ms, 7109 req/s
status counts: 200:1000 500:500; failures: 0
latency ms: p50 1.6, p95 4.5, p99 17.6, max 21.5
```

Caveats: synthetic endpoints, localhost, one run, Node client on the same machine; it is a stability/smoke soak (1500 mixed requests, including fault responses that must not kill the server), not a long-running memory-leak certification. The script exits non-zero on any failure.

## Platform verification

| Platform | Compiler/JS/web suites (`npm test`, 84 tests) | Native Blood builds / server / WASM | Notes |
| --- | --- | --- | --- |
| Windows 11 x64 | ✅ 161/161 full suite (Blood 0.0.23; 145/145 at Phase 15 on 0.0.22) | ✅ verified (Phases 1–15 + `.bhtml`) | Primary development platform (Blood 0.0.23 Windows zip, LLVM 23.1.7, VS 2022; upgraded from 0.0.22 on 2026-12-26). |
| Linux x64 (WSL2 Ubuntu 24.04) | ✅ 84/84 pass (`node --test tests/compiler.test.ts tests/js-backend.test.ts tests/web.test.ts` with Node 26.12.1) | ⚠️ not run in this environment | WSL has no Node/clang installed and `sudo` needs a password; a Linux Node 26.12.1 binary was fetched into `/tmp` for the Node-only suites. Native Blood builds on Linux need the official `blood-0.0.23-linux-x86_64.tar.gz` plus `clang` (the Linux run was done before the 0.0.23 upgrade). |
| macOS | ❌ not tested | ❌ not tested | No Apple hardware in this environment. |

The Linux run covers the compiler, checker, formatter/linter/doc code invoked by those tests, JavaScript backend codegen/execution, and web-mode codegen/module/dev-server/build code (all platform-independent Node code). Windows-specific paths in CLI/build/toolchain/server code and all Blood invocations remain verified on Windows only.

## What Phase 15 did not include

- Full Linux/macOS integration runs (native Blood toolchain, server binaries, browser tests).
- Package registry/semver resolution/lockfile (local path packages only).
- Docs website generator, self-hosting, code-split web bundles, SSE/WebSocket server-side support, LSP hover/definition/rename, persistent REPL history.
