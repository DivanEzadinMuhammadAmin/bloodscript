<p align="center">
  <strong>Bismillah ir-Rahman ir-Rahim</strong><br />
  بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/DivanEzadinMuhammadAmin/bloodscript/3114c72be1b0db0b9f8e66b8829facbfe00fa6db/assets/logo-dark.svg" />
    <img src="https://raw.githubusercontent.com/DivanEzadinMuhammadAmin/bloodscript/3114c72be1b0db0b9f8e66b8829facbfe00fa6db/assets/logo-light.svg" width="440" alt="BloodScript" />
  </picture>
</p>

# BloodScript

**BloodScript is a statically typed, JavaScript-inspired language that compiles through [Blood](https://github.com/anomalyco/blood) (MIT) into native executables or WebAssembly — with a native HTTP server mode and a JavaScript backend for browser and Node apps.**

> **Status:** alpha / experimental (not security-audited). Toolchain: Blood **v0.0.23** (`f3fc22cb`). **161/161 tests pass** on Windows 11 x64. New here? Read **[docs/overview.md](docs/overview.md)** — the one-page answer to “what is BloodScript?” — and **[LIMITS.md](LIMITS.md)** for what it does not do yet.
>
> **Database support:** SQLite works in native server mode today. **MySQL and PostgreSQL are not supported yet** — adapters are planned, with no ETA. See [LIMITS.md](LIMITS.md).

## What it gives you

- **One language, several targets** — `.bs` / `.bloodscript` sources compile to native executables, WebAssembly, ES modules, or a native HTTP server, all through Blood.
- **PHP-style server pages** — `.bhtml` files mix HTML/CSS/JS with BloodScript islands (`<?blood> … <blood?>`, `<?blood= … <blood?>`, `<?blood!= … <blood?>`), rendered by a native Blood server with SQLite, sessions, CSRF and zero browser JavaScript: `res.html(page("views/board.bhtml"))`.
- **Browser apps** — JS-backend web layer with `async`/`await`, `fetch`, JSON, timers, storage, `Event`, `Element` handles, routing and SSE/WebSocket clients; or the WASM web backend for classic `dom.*` apps compiled by Blood.
- **Language** — `let`/`const`, type inference, `number`/`float`/`string`/`boolean`, arrays, structural objects, `T?` optionals (`??`, narrowing), `Map`/`Set`, `Json`, inline arrows, `switch`, `do…while`, `try/catch/throw`, modules and local path packages.
- **Tooling** — `bloodscript` CLI (`run`, `build`, `emit`, `check`, `dev`, `web build`, `serve`, `fmt`, `lint`, `test`, `doc`, `new`, `pkg`, `repl`, `lsp`), VS Code extension with grammars, snippets, icons and LSP client, Prism/highlight.js/Shiki grammars, VSIX package and Linguist kit.

## Requirements & setup (Windows)

Verified platform: **Windows 11 x64**. Linux/macOS native builds are not tested yet.

You need:
- **Node.js 26.x** on `PATH` — required by the CLI and `bin\bloodscript.cmd` (<https://nodejs.org/>).
- **LLVM/Clang 23.x** — tested with LLVM 23.1.7 (<https://github.com/llvm/llvm-project/releases>). `scripts\env.ps1` finds `clang.exe` on `PATH`, in `C:\Program Files\LLVM\bin`, or in the folder named by the `BLOODSCRIPT_LLVM` environment variable.
- **Blood v0.0.23** Windows x64 compiler — `scripts\setup.ps1` downloads the official release, verifies its SHA-256 and extracts it to `toolchain\blood-0.0.23\`. Manual alternative: download `blood-0.0.23-windows-x86_64.zip` from the [v0.0.23 release](https://github.com/anomalyco/blood/releases/tag/v0.0.23) and extract it so `toolchain\blood-0.0.23\bin\blood.exe` exists.
- **Visual Studio 2022 + Windows SDK** — the configuration used for native Windows builds here (see [Toolchain & upstream pin](#toolchain--upstream-pin)).
- Optional: Playwright + Chromium for browser tests; VS Code or VS Code Insiders for the extension.

From a fresh clone:

```powershell
git clone https://github.com/DivanEzadinMuhammadAmin/bloodscript
cd bloodscript

.\scripts\setup.ps1        # checks Node + LLVM; downloads/verifies Blood 0.0.23 into toolchain\ (~114 MB; skipped if present)
. .\scripts\env.ps1         # loads Blood + LLVM + the bloodscript command into this PowerShell session

bloodscript version
bloodscript run examples/hello.bs
```

- If PowerShell blocks `setup.ps1`, run `powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1`.
- If LLVM is installed elsewhere, set `$env:BLOODSCRIPT_LLVM = 'D:\LLVM\bin'` before running `setup.ps1` / `env.ps1`.
- **Every new terminal needs `. .\scripts\env.ps1` first** (dot + space), otherwise `bloodscript` is not recognized. Without loading the environment you can run `node src/cli.ts <command> ...`.
- The first SQLite server build downloads Blood's `sql` + `sql.sqlite` packages (network access or a warm `%LOCALAPPDATA%\blood\pkgs` cache).
- **Linux:** Node-only CLI tests pass on Linux x64 (WSL2 Ubuntu) with Node 26; native Blood builds/server/WASM are untested there. Install Node 26, LLVM/Clang and Blood 0.0.23 manually and use `node src/cli.ts ...`. **macOS:** untested.

`toolchain/` and `vendor/blood/` are not committed (about 430 MB of third-party binaries/source): `setup.ps1` fetches the pinned Blood compiler, and the upstream commit is recorded in [Toolchain & upstream pin](#toolchain--upstream-pin).

## Quickstart (after setup)

```powershell
bloodscript run examples/hello.bs           # native backend (Blood)
bloodscript run examples/tour.bs            # language tour
bloodscript build examples/hello.bs -o hello.exe
bloodscript build examples/tour.bs --target js -o tour.mjs; node tour.mjs
bloodscript build examples/lib.bs --target wasm32-unknown -o lib.wasm

bloodscript dev examples/apps/task-board-js   # browser task board (JS backend) -> http://127.0.0.1:4321/

cd examples/apps/task-board-server            # PHP-style task board (native server, .bhtml, SQLite, zero browser JS)
bloodscript serve server.bloodscript --port 8080   # -> http://127.0.0.1:8080/
```

`bloodscript` runs from the repo (`bin\bloodscript.cmd`); there is no global install. More commands: [docs/INDEX.md](docs/INDEX.md).

## A taste of `.bhtml`

```html
<?blood>
const rows = dbQuery("SELECT id, text, done FROM tasks ORDER BY id", [], { id: 0, text: "", done: 0 });
<blood?>
<h1>Tasks (<?blood= rows.length <blood?>)</h1>
<ul>
  <?blood> for (const task of rows) { <blood?>
    <li class="<?blood= task.done == 1 ? "done" : "" <blood?>"><?blood= task.text <blood?></li>
  <?blood> } <blood?>
</ul>
```

Everything outside the tags is plain HTML/CSS/JS. `page("views/x.bhtml")` is compiled into the server executable and can use server globals/functions, `req`/`res`/`session`/`csrf*`/`db*` and partials. See [docs/server.md](docs/server.md) for the full guide.

## Backends & modes

| Mode | How to run | Logic runs in | Browser JS? | Notes |
| --- | --- | --- | --- | --- |
| **Native (strict)** | `bloodscript run/build` | Native exe / WASM compiled by Blood | No | No `dom.*`, files, env or argv; WASM exports only effect-free scalar functions |
| **JavaScript backend** | `build --target js`, `emit --target js` | Node.js / browser ES module | Yes (for web) | Full web API layer; stored closures/function values allowed |
| **WASM web** | `dev` / `web build --backend wasm` | Browser WebAssembly via Blood (+ glue) | Glue only | Classic `dom.*` subset; Phase 12/13 features rejected with `--backend js` hints |
| **Server** | `serve`, `build --target server` | Native Blood HTTP server | No with `render()` / `.bhtml` | SQLite, sessions, CSRF, uploads, static files, templates, `.bhtml` pages |

Ways to build a website (JS-backend app, WASM web app, server inline HTML, `render()` templates, `.bhtml` pages, static/API+SPA, hybrid) are compared in [docs/overview.md](docs/overview.md).

### Environment variables (server mode)

Native server programs read configuration with `env("NAME")` (available inside handlers and `.bhtml` page code):

```bloodscript
function home(): void {
    res.text("hello " + env("APP_NAME"));
}
```

- `env(name)` returns the value read **once at startup** as a string (`""` if unset). Restart the server after changing a variable.
- **Terminal only:** `$env:APP_NAME = "BloodScript"` before `bloodscript serve ...` — lasts for that PowerShell session only.
- **System / user environment variables:** add `APP_NAME` in Windows **System Properties → Environment Variables**, or run `setx APP_NAME "BloodScript"`. Variables added there are inherited by servers started from **new** terminals/processes. For a running server, restart it from a new terminal after setting them.
- **Built-in server variables** (read at startup): `PORT`, `WORKERS`, `IDLE_TIMEOUT_MS`, `READ_TIMEOUT_MS`, `MAX_BODY_BYTES`, `LOG_REQUESTS`, `SHUTDOWN_TOKEN`, `SESSION_TTL_SECONDS`.
- Not available in strict native scripts/binaries (`bloodscript run`, plain native executables), and there is no automatic `.env` file loader. Details: [docs/server.md](docs/server.md) and [docs/deployment.md](docs/deployment.md).

## Demo apps

| Demo | Backend | Files | Run |
| --- | --- | --- | --- |
| [`examples/apps/task-board-js`](examples/apps/task-board-js/) | JavaScript backend (browser) | `index.html`, `style.css`, `app.bs` → `app.js` | `bloodscript dev examples/apps/task-board-js` |
| [`examples/apps/task-board-server`](examples/apps/task-board-server/) | Native Blood server, `.bhtml`, SQLite, zero JS | `server.bloodscript`, `views/board.bhtml`, `public/style.css` | `cd examples/apps/task-board-server` then `bloodscript serve server.bloodscript --port 8080` |

More examples: [`examples/web/counter`](examples/web/counter/) (JS + WASM web), [`examples/web/notes`](examples/web/notes/) (SPA), [`examples/server/notes`](examples/server/notes/), [`examples/server/journal`](examples/server/journal/) (SQLite + scrypt accounts + CSRF + uploads).

## Documentation

| Start here | What it covers |
| --- | --- |
| [docs/overview.md](docs/overview.md) | **What is BloodScript?** — pitch, architecture, backends, website-building ways, current state |
| [docs/INDEX.md](docs/INDEX.md) | Index of every doc, editor resource, example and test command |
| [docs/spec-v0.1.md](docs/spec-v0.1.md) | Language specification |
| [docs/features.md](docs/features.md) | Detailed feature guide (server, web, tooling, hardening, stdlib, JS interop, semantics) |
| [docs/server.md](docs/server.md) · [docs/web.md](docs/web.md) · [docs/tooling.md](docs/tooling.md) · [docs/hardening.md](docs/hardening.md) · [docs/deployment.md](docs/deployment.md) · [docs/js-interop.md](docs/js-interop.md) | Guides by area |
| [LIMITS.md](LIMITS.md) | Complete, honest limits inventory |
| [docs/history.md](docs/history.md) | Phase-by-phase project history and roadmap |
| [editors/README.md](editors/README.md) | VS Code extension, `.bhtml` highlighting, Prism/highlight.js/Shiki, Linguist kit |

## Editor support

[`editors/vscode/`](editors/vscode/) is a dependency-free VS Code extension: TextMate grammars `source.bloodscript` and `text.html.bhtml` (HTML/CSS/JS + BloodScript inside `<?blood>` tags), language configs, snippets, brand icon, Seti-based **BloodScript Icons** file icon theme for `.bs`/`.bloodscript`/`.bhtml`, and an LSP client (`bloodscript lsp` diagnostics, formatting, symbols, completion; server-mode and web-mode `.bloodscript` diagnostics; mapped `.bhtml` diagnostics).

Download the packaged VSIX (release asset, not committed) from [GitHub Releases](https://github.com/DivanEzadinMuhammadAmin/bloodscript/releases/latest), then install it:

```powershell
code --install-extension bloodscript-0.1.0.vsix
# or VS Code Insiders:
code-insiders --install-extension bloodscript-0.1.0.vsix
```

Or use **Extensions → … → Install from VSIX** in the editor and reload. Pick **BloodScript Icons** via *File Icon Theme*. If `bloodscript` is not on `PATH`, set `bloodscript.path` in your settings to `<repo>\bin\bloodscript.cmd`. See [editors/README.md](editors/README.md) for building the VSIX locally and other highlights.

## Project layout

```
bloodscript/
├─ README.md · LIMITS.md · LICENSE · .gitignore · package.json
├─ src/                       compiler + CLI (TypeScript, runs on Node 26 with no build step)
│  ├─ lexer.ts parser.ts ast.ts checker.ts
│  ├─ codegen.ts codegen_blood_runtime.ts codegen_js.ts codegen_server.ts codegen_wasm_web.ts
│  ├─ bhtml.ts template.ts bundler.ts compiler.ts
│  ├─ formatter.ts linter.ts docgen.ts scaffold.ts pkg.ts lsp.ts repl.ts
│  └─ cli.ts toolchain.ts webwasm.ts wasm_loader.ts webbuild.ts devserver.ts
├─ bin/bloodscript.cmd        launcher for PowerShell/cmd
├─ docs/                      overview, INDEX, spec-v0.1, features, history, server, web, tooling,
│                             hardening, deployment, js-interop
├─ examples/                  hello/fizzbuzz/fib/arrays/objects/primes/tour/stdlib/lib .bs
│  ├─ apps/task-board-js/     Daily Focus demo — JavaScript backend
│  ├─ apps/task-board-server/ Daily Focus demo — native server, .bhtml, SQLite, zero JS
│  ├─ web/counter/ · web/notes/ · server/notes/ · server/journal/
├─ editors/                   vscode/ · prism/ · highlightjs/ · shiki/ · linguist/ · README.md
├─ assets/                    icon.svg (core mark) · logo-light.svg · logo-dark.svg · icon-tile.svg
│                             social-preview.png · README.md · alternates/ (braces, prompt)
├─ scripts/                   setup.ps1 · env.ps1 · bench-server.ts · soak-server.ts
├─ tests/                     compiler, phase13, tooling, bhtml, hardening, js-backend, web, wasmweb,
│                             server, browser (Playwright), e2e  — 161 tests
├─ vendor/blood/              upstream Blood checkout (local only, pinned v0.0.23 / f3fc22cb)
└─ toolchain/blood-0.0.23/    official Blood v0.0.23 Windows x86_64 release (local only)
```

## Tests

```powershell
npm test              # 84 Node-only tests: compiler + JavaScript backend + web
npm run test:all      # everything: 161 tests (~90 s warm on this machine; needs Blood + LLVM)
```

Individual suites: `test:phase13`, `test:tooling`, `test:bhtml`, `test:hardening`, `test:server`, `test:wasmweb`, `test:browser` (Playwright/Chromium, skipped if absent), `test:e2e`; benchmarks: `bench:server`, `soak:server`. Details in [docs/INDEX.md](docs/INDEX.md). Contributing and bug-report guidance: [CONTRIBUTING.md](CONTRIBUTING.md). There is no hosted CI yet; native Blood tests are verified on Windows, while the Node-only suites run anywhere with Node 26.

## Toolchain & upstream pin

- **Blood 0.0.23** — official `blood-0.0.23-windows-x86_64.zip` (~114 MB) extracted to `toolchain\blood-0.0.23\` (SHA-256 `5db3eb5c56217271f373b0000e5e6f8943a2eb22bf043af9d9da8aa95a2869dc`, verified by `scripts\setup.ps1`). Upgraded from 0.0.22 on 2026-12-26.
- **LLVM 23.1.7** at `C:\Program Files\LLVM\bin`; **Visual Studio 2022** + Windows SDK 10.0.26100; **Node.js 26.12.1**; Playwright + Chromium (optional, browser tests).
- Load via `. .\scripts\env.ps1` (adds Blood, LLVM and `bin/` to the session). Neither `toolchain/` nor `vendor/blood/` is committed to the repository; the upstream pin below records the Blood revision used for verification.

| Item | Value |
| --- | --- |
| Upstream repo | https://github.com/anomalyco/blood (MIT, © 2026 Anomaly) |
| Upstream commit | `f3fc22cb` (`release: prepare v0.0.23`, 2026-12-25) |
| Release | `v0.0.23` |

Blood is pre-alpha: no backward compatibility before 1.0. Pin versions and re-verify after upgrades.

## Roadmap

Phases 1-15, the `.bhtml` pages, editor/highlighter/branding work and the Blood 0.0.23 upgrade are **done** (details: [docs/history.md](docs/history.md)). Future work (no dates promised): package registry/semver/lockfile, docs website generator, self-hosting, web bundling/code-splitting, server-side SSE/WebSocket/streaming, outbound HTTP/email, **PostgreSQL/MySQL server adapters**, background jobs, multi-instance sessions, full Linux/macOS Blood verification, hosted CI, longer soak campaigns. Full limits: [LIMITS.md](LIMITS.md).

## License

MIT — see [LICENSE](LICENSE). Bundled third-party notices: [editors/vscode/ThirdPartyNotices.txt](editors/vscode/ThirdPartyNotices.txt) (Seti icon theme). Upstream Blood is MIT, © 2026 Anomaly.
