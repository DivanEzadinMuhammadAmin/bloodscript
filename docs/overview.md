# What is BloodScript?

**BloodScript is a statically typed, JavaScript-inspired language that compiles through [Blood](https://github.com/anomalyco/blood) into native executables or WebAssembly — with a native HTTP server mode and a JavaScript backend for browser/Node apps.**

It is an alpha-stage project (pre-1.0) built for learning, prototyping and small full-stack apps. The compiler is written in TypeScript and runs directly on Node 26 (no build step, no dependencies).

| | |
| --- | --- |
| **Source files** | `.bs` / `.bloodscript` programs; `.bhtml` server pages (HTML + BloodScript islands); `.html` data templates for `render()` |
| **Built on** | Blood **v0.0.23** (MIT, upstream tag `v0.0.23` / `f3fc22cb`) |
| **Compiler** | `src/` — lexer → parser → checker → code generators (`codegen.ts`, `codegen_js.ts`, `codegen_server.ts`, `codegen_wasm_web.ts`, `bhtml.ts`) |
| **Backends** | Native Blood executable / WASM exports; JavaScript ES modules; WASM web (limited); native Blood HTTP server |
| **Tests** | **161 tests** (`npm run test:all`), all passing on Windows 11 x64 with Blood 0.0.23 (~90 s warm) |
| **Status** | Alpha / experimental; not security-audited; upstream Blood is pre-alpha |
| **License** | MIT (upstream Blood license kept) |

## Architecture

```
app.bs ──▶ lexer ──▶ parser ──▶ checker ──┬─▶ codegen (Blood) ──▶ blood run / build ──▶ native exe
                                          │                                        └──▶ WASM exports (+ .mjs loader)
                                          ├─▶ codegen_js (ES module) ──▶ Node / browser / JS callers
                                          ├─▶ codegen_wasm_web (Blood) ──▶ blood build ──▶ app.wasm ──▶ browser (+ glue)
                                          └─▶ codegen_server (Blood) ──▶ blood build ──▶ native HTTP server exe
                                                                                         ├─ routes, req/res, sessions,
                                                                                         ├─ SQLite, uploads, templates,
                                                                                         └─ .bhtml pages (page("views/x.bhtml"))
```

- `bloodscript run file.bs` writes generated Blood to a temp folder and runs it with `blood`.
- `bloodscript build file.bs` picks the target: default native (Blood), `js` (ES module), `wasm32-unknown` (cdylib + `@export` wrappers + generated loader), or `--target server` (native HTTP server).
- `bloodscript dev` / `bloodscript web build` pick the web backend: `js` (default) or `wasm`.

## Backends / modes

| Mode | Command | Logic runs in | Browser JavaScript? | Notes |
| --- | --- | --- | --- | --- |
| **Native (strict)** | `run`, `build`, `build --target wasm32-unknown` | Native executable / WebAssembly compiled by Blood | No | No `dom.*`, files, env or argv; WASM exports only effect-free scalar functions |
| **JavaScript backend** | `build --target js`, `emit --target js` | Node.js / browser (ES module) | Yes (for web) | Full web API layer, stored closures/function values allowed |
| **WASM web** | `dev/build --backend wasm` | Browser WebAssembly compiled by Blood (+ small JS glue) | Glue only | Classic `dom.*` subset; Phase 12/13 features rejected with `--backend js` hints |
| **Server** | `serve`, `build --target server` | Native Blood HTTP server executable | No (with `render()` / `.bhtml`) | SQLite, sessions, CSRF, uploads, static files, templates, `.bhtml` pages |

## Ways to build a website

| Way | Where the logic runs | HTML authoring | Example |
| --- | --- | --- | --- |
| 1. JS-backend web app | Browser (compiled JS) | `index.html` + CSS; BloodScript updates DOM | `examples/apps/task-board-js`, `examples/web/counter` |
| 2. WASM web app | Browser (WebAssembly via Blood) | Static HTML + classic `dom.*` | `examples/web/counter --backend wasm` |
| 3. Server mode, inline HTML | Native Blood server | Strings in `server.bloodscript` → `res.html(...)` | docs: `server.md` |
| 4. Server mode + `render()` templates | Native Blood server | `views/*.html` with `{{ }}`, `{% if %}`, `{% for %}` | `examples/server/notes` |
| 5. Server mode + `.bhtml` pages | Native Blood server | HTML/CSS/JS + `<?blood> … <blood?>`, `<?blood= … <blood?>`, `<?blood!= … <blood?>` | `examples/apps/task-board-server` |
| 6. Server mode + static/API | Server JSON API + browser SPA | Static HTML/CSS/JS + JSON endpoints | `examples/web/notes` + `examples/server/notes`; `examples/server/journal` |
| 7. Hybrid | Both | Server-rendered forms + optional small JS | Combine 3–6 |

`.bhtml` pages are compiled into the server executable and can use server globals/functions, `req`/`res`/`session`/`csrf*`/`db*` and partials via `page("views/part.bhtml")`. Old `render()` templates stay supported for simple data-driven templates.

## What's included

- **Language:** `let`/`const`, type inference, `number` (i64) / `float` / `string` / `boolean`, arrays, structural objects, `T?` optionals with `??` and `== null` narrowing, `Map<string, V>` / `Set<string>`, `Json`, inline arrows/callbacks, `switch`, `do…while`, `try/catch/throw` (string errors), modules (`import`), local path packages.
- **Standard library:** `Math.*`, string/array methods, array callbacks, JSON + `json*` accessors everywhere, `parseInt`/`parseFloat`, `nowMs`/`dateText`, `console.log`.
- **Web APIs (JS backend):** `async`/`await` + `Promise<T>`, `fetch`, `JSON`, timers, `localStorage`/`sessionStorage`, `Event`, `Element` handles, hash/history routing helpers, SSE/WebSocket clients, native ES module imports.
- **Server mode:** routes + `{params}`, `req`/`res`, SQLite (`dbOpen`, `dbScript`, `dbExec`, `dbQuery`), multipart uploads + `bytes`, scrypt password hashing, signed session cookies, CSRF tokens, static files, `render()` templates, `.bhtml` pages, fault containment, timeouts, request logging, graceful shutdown, worker pool.
- **Tooling:** `fmt`, `lint`, `test`, `doc`, `new`, `pkg`, `repl`, `lsp`, `dev`, `web build`, `serve`, VS Code extension (grammars, snippets, icons, LSP client), Prism/highlight.js/Shiki grammars, VSIX package, GitHub Linguist kit.
- **Docs:** spec, server/web/tooling/hardening/deployment/js-interop guides, feature guide, history, and an explicit [limits inventory](../LIMITS.md).

## Demo apps

| Demo | Backend | Files | Run |
| --- | --- | --- | --- |
| `examples/apps/task-board-js` | JavaScript backend (browser) | `index.html`, `style.css`, `app.bs` → `app.js` | `bloodscript dev examples/apps/task-board-js` |
| `examples/apps/task-board-server` | Native Blood server, `.bhtml`, SQLite, zero JS | `server.bloodscript`, `views/board.bhtml`, `public/style.css` | `cd examples/apps/task-board-server` then `bloodscript serve server.bloodscript --port 8080` |

Both implement the same "Daily Focus" task board (add/toggle/delete/clear tasks, filters, stats, progress bar, dark mode) so their approaches can be compared.

## Current state

- **Done:** Phases 1–15 (language core, JS/WASM interop, web layer, server mode v1.1, Phase 13 language/JSON/Map/Set/stdlib, tooling, hardening/LSP/REPL/fuzz/soak) plus post-Phase-15 additions: brand icons & Seti-based icon theme, syntax highlighters, VSIX packaging, demo apps, `.bhtml` pages, Blood **v0.0.23** upgrade, web-mode editor diagnostics.
- **Verified:** 161/161 tests on Windows 11 x64 with Blood 0.0.23; Linux x64 verified for the Node-side suites (84/84) in WSL2 Ubuntu 24.04 before the 0.0.23 upgrade; native Blood builds/server/WASM and browsers on Linux/macOS are untested.
- **Not built yet / limits:** package registry & semver, docs-site generator, self-hosting, web bundling/code-splitting, server-side SSE/WebSockets/streaming, outbound HTTP/email from server handlers, PostgreSQL/MySQL adapters, background jobs, multi-instance sessions, full Linux/macOS verification, longer soak campaigns. See [LIMITS.md](../LIMITS.md) for the complete inventory.

## Where to go next

- [INDEX.md](INDEX.md) — index of every document, editor resource and example.
- [spec-v0.1.md](spec-v0.1.md) — language specification.
- [features.md](features.md) — detailed feature guide (server, web, tooling, hardening, stdlib, semantics).
- [server.md](server.md) / [web.md](web.md) / [tooling.md](tooling.md) / [hardening.md](hardening.md) / [deployment.md](deployment.md) / [js-interop.md](js-interop.md).
- [history.md](history.md) — phase-by-phase project history.
- [../LIMITS.md](../LIMITS.md) — everything BloodScript does not do yet.
- [../editors/README.md](../editors/README.md) — VS Code extension, highlighters and editor setup.
