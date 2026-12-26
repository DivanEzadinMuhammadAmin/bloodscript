# BloodScript documentation index

Start here: **[overview.md](overview.md) — What is BloodScript?** (pitch, architecture, backends, ways to build a website, current state).

## Core reading

| Document | What it covers |
| --- | --- |
| [overview.md](overview.md) | What BloodScript is, architecture diagram, backends/modes, 7 website-building ways, demos, current state |
| [spec-v0.1.md](spec-v0.1.md) | Language specification: lexical structure, types, declarations, functions, expressions, statements, objects, loops/effects, web mode, stdlib, server mode + `.bhtml`, modules, not-in-v0.1 list |
| [features.md](features.md) | Detailed feature guide: server mode (routes, DB, uploads, sessions, security, `.bhtml`, templates, runtime), web mode APIs and WASM web backend, tooling, hardening/LSP/REPL, stdlib, JS interop, language notes |
| [../LIMITS.md](../LIMITS.md) | Complete, honest inventory of current limits (platforms, language, backends, stdlib, modules, server, web, tooling, ecosystem, publishing) |
| [history.md](history.md) | Phase-by-phase project history (Phases 1–15, post-Phase-15 additions, roadmap) |

## Guides

| Document | What it covers |
| --- | --- |
| [server.md](server.md) | Server mode: routes, SQLite, uploads/bytes, sessions, CSRF, security, `render()` templates, **`.bhtml` pages**, runtime/workers/timeouts/shutdown, benchmark, limits, tests |
| [web.md](web.md) | Web development: `dev` / `web build`, web mode, async/fetch/JSON, timers/storage, Event objects, Element handles, routing, SSE/WebSocket, modules, WASM web backend and its limits |
| [tooling.md](tooling.md) | `fmt`, `lint`, `test`, `doc`, `new`, `pkg` (local packages), VS Code extension, limits |
| [hardening.md](hardening.md) | LSP (`bloodscript lsp`), REPL, fuzzing/property tests, server soak, platform verification table, not-done list |
| [deployment.md](deployment.md) | Deployment recipes: Caddy/nginx TLS proxy, systemd/NSSM/Task Scheduler services, shutdown, SQLite/upload backups, production checklist |
| [js-interop.md](js-interop.md) | Calling BloodScript from JavaScript via the JS backend and WASM exports + generated loader |

## Editors, highlighters & branding

| Path | What it is |
| --- | --- |
| [../editors/README.md](../editors/README.md) | VS Code extension install/usage, `.bhtml` pages, Prism.js, highlight.js, Shiki, GitHub Linguist kit, known highlighter limits |
| [../editors/vscode/](../editors/vscode/) | Dependency-free VS Code extension: TextMate grammars (`source.bloodscript`, `text.html.bhtml`), language configs, snippets, LSP client (`extension.js`), icon, Seti-based icon theme |
| [../editors/prism/](../editors/prism/) | Prism.js grammar (`bloodscript` + `bs` alias) |
| [../editors/highlightjs/](../editors/highlightjs/) | highlight.js v11 grammar |
| [../editors/shiki/](../editors/shiki/) | Shiki usage notes for the TextMate grammar |
| [../editors/linguist/](../editors/linguist/) | GitHub Linguist submission kit (prepared, not submitted) + MIT samples |
| [../assets/icon.svg](../assets/icon.svg) | Master mark: the new **core** design (gradient drop with `{ }` braces and an inner drop cutout, cleaned of metadata); base for the file-extension icons and extension icon |
| [../assets/logo-light.svg](../assets/logo-light.svg) · [../assets/logo-dark.svg](../assets/logo-dark.svg) | Horizontal BloodScript wordmarks for light (dark text) and dark (light text) backgrounds — README header uses both via `<picture>` |
| [../assets/social-preview.png](../assets/social-preview.png) | 1280×640 GitHub repository social preview |
| [../assets/icon-tile.svg](../assets/icon-tile.svg) | White rounded tile with the core mark; source of `editors/vscode/icon.png` |
| [../assets/alternates/](../assets/alternates/) | Alternate marks: centered `{}` braces and terminal `>_` prompt drop |
| [../assets/newlogos/](../assets/newlogos/) | Original supplied SVGs for the current logo set, kept untouched with their C2PA metadata (`bloodscript-core.svg`, `-braces.svg`, `-prompt.svg`, `-logo-light.svg`, `-logo-dark.svg`) |
| [../assets/source/old/](../assets/source/old/) | Previous logo drafts kept for reference (old drop-with-braces files) |
| [../assets/README.md](../assets/README.md) | Brand asset map: shipping files, originals and alternates |
| [VS Code extension VSIX](https://github.com/DivanEzadinMuhammadAmin/bloodscript/releases/latest) | Packaged extension (`bloodscript-0.1.0.vsix`) as a GitHub Releases asset; built artifact, not committed |

## Examples

| Path | What it shows |
| --- | --- |
| [../examples/apps/task-board-js/](../examples/apps/task-board-js/) | "Daily Focus" task board on the JavaScript backend (`index.html`, `style.css`, `app.bs` → `app.js`, browser state) |
| [../examples/apps/task-board-server/](../examples/apps/task-board-server/) | Same task board PHP-style: native Blood server, SQLite, `.bhtml` pages, **zero JavaScript** |
| [../examples/web/counter/](../examples/web/counter/) | Classic `dom.*` web counter that runs on both JS and WASM web backends |
| [../examples/web/notes/](../examples/web/notes/) | SPA notes client (async/fetch/JSON/events/handles/timers/storage/modules) |
| [../examples/server/notes/](../examples/server/notes/) | Server mode notes app (routes, `render()` templates, JSON, sessions, static files) |
| [../examples/server/journal/](../examples/server/journal/) | Full-stack SQLite journal (scrypt accounts, CSRF forms, avatar uploads, fault demo) |
| `../examples/*.bs` | Language tours: hello, fizzbuzz, fib, arrays, objects, primes, tour, stdlib, lib |

## Commands & tests

| Command | Purpose |
| --- | --- |
| `.\scripts\setup.ps1` / `. .\scripts\env.ps1` | Fresh Windows setup: download + verify Blood 0.0.23 into `toolchain/`, then load Blood + LLVM + CLI into the session |
| `bloodscript help` | CLI overview |
| `bloodscript run/build/emit/check` | Strict/native compile, JS backend (`--target js`), WASM exports (`--target wasm32-unknown`) |
| `bloodscript dev` / `bloodscript web build` | Web dev server / static build (JS or WASM backend) |
| `bloodscript serve` / `build --target server` | Native Blood HTTP server |
| `bloodscript fmt/lint/test/doc/new/pkg/repl/lsp` | Tooling commands |
| `npm test` | 84 Node-only tests (compiler, JS backend, web) |
| `npm run test:phase13`, `test:tooling`, `test:bhtml`, `test:hardening`, `test:server`, `test:wasmweb`, `test:browser`, `test:e2e` | Suites by area |
| `npm run test:all` | Everything: **161 tests** (~90 s warm; Blood 0.0.23) |
| `npm run bench:server`, `npm run soak:server` | Server benchmark and soak smoke |

## Toolchain & upstream

- Blood **v0.0.23** — `toolchain/blood-0.0.23/` (official Windows x86_64 release), `vendor/blood/` at tag `v0.0.23` (`f3fc22cb`); see the Toolchain and Upstream pin sections in [../README.md](../README.md).
- Load the toolchain in PowerShell with `. .\scripts\env.ps1` from the repository root.
- Upstream: <https://github.com/anomalyco/blood> (MIT, pre-alpha; no backward-compatibility promise before 1.0).
- Reference for PHP-style ideas: <https://github.com/php/php-src> (BSD-3-Clause; concepts only, no code copied).
