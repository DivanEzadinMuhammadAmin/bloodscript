# Contributing to BloodScript

Thanks for testing BloodScript. It is an early alpha, so honest bug reports, reproducible examples and focused fixes are the most useful contributions.

New here? Read [README.md](README.md) for setup, [docs/overview.md](docs/overview.md) for what the project is, and [LIMITS.md](LIMITS.md) for what is **not** implemented yet.

## Set up a development copy (Windows)

Requirements: Node.js 26.x, LLVM/Clang 23.x, and Blood v0.0.23 (plus Visual Studio 2022 + Windows SDK for native linking, matching the verified configuration).

```powershell
git clone https://github.com/DivanEzadinMuhammadAmin/bloodscript
cd bloodscript
.\scripts\setup.ps1     # checks Node + LLVM; downloads + verifies Blood 0.0.23 into toolchain\
. .\scripts\env.ps1      # run this in every new PowerShell window
bloodscript version
bloodscript run examples/hello.bs
```

- If `setup.ps1` is blocked by PowerShell execution policy: `powershell -ExecutionPolicy Bypass -File .\scripts\setup.ps1`.
- If LLVM is not in `C:\Program Files\LLVM\bin` or on `PATH`, set `$env:BLOODSCRIPT_LLVM = '<folder containing clang.exe>'` first.
- `toolchain/`, `vendor/`, `dist/`, databases and `*.vsix` are local/generated and not committed.

## Run the tests

```powershell
npm test                  # 84 Node-only tests (compiler, JS backend, web) - no Blood/LLVM needed
npm run test:all          # full suite: 161 tests (includes native Blood builds; needs the loaded toolchain)
```

Useful subsets while working: `npm run test:phase13`, `test:tooling`, `test:bhtml`, `test:hardening`, `test:server`, `test:wasmweb`, `test:browser` (Playwright/Chromium; skipped if missing), `test:e2e`. Tests use Node's built-in test runner (`node --test`); there are no npm dependencies.

The full suite currently takes ~2.5 minutes warm on the development machine; native Blood builds inside it take most of the time. There is no hosted CI yet — Node-only suites run on Linux too, while native tests are verified on Windows 11 x64.

## Try the demos

```powershell
bloodscript dev examples/apps/task-board-js              # JS-backend task board -> http://127.0.0.1:4321/

cd examples/apps/task-board-server
bloodscript serve server.bloodscript --port 8080         # .bhtml + SQLite task board -> http://127.0.0.1:8080/
```

Run the server demo from its own folder: `demo.db` and `public/` resolve relative to the working directory.

## Ground rules

- **No build step, no dependencies for the compiler/CLI.** `src/` is TypeScript executed directly by Node 26 (type stripping); keep it dependency-free.
- **Tests first.** Add or update tests under `tests/` for compiler, CLI, web, server or tooling changes. Run the relevant suite, and `npm run test:all` if you have the toolchain.
- **Keep limits honest.** If a change adds or removes a limitation, update [LIMITS.md](LIMITS.md) and the relevant doc (for example `docs/server.md` when changing SQLite/server behaviour). Do not advertise MySQL/PostgreSQL or other unimplemented features as supported.
- **Docs index.** New docs should be linked from [docs/INDEX.md](docs/INDEX.md).
- **Small, focused changes.** Match the existing style (4-space indentation, plain TypeScript, no speculative abstractions). One topic per pull request.
- **Server/database changes:** SQLite is the only database today (`dbOpen`, `dbQuery`, `dbExec`, `dbScript`); parameters are strings only and database calls run under the server state lock. New databases require new adapters and end-to-end tests, not just a README claim.

## Reporting bugs

Open an issue with:

- Your OS and architecture, Node version (`node --version`), and Blood version (`blood --version`).
- The exact command you ran and the full error output.
- A minimal `.bs` or `.bhtml` example that reproduces the problem.
- What you expected instead.

Remove secrets, tokens, personal data and private database contents before posting logs. The issue template in `.github/ISSUE_TEMPLATE/bug_report.md` lists these fields.

## Good places to help

- MySQL and PostgreSQL adapters for native server mode (planned, not implemented yet — see [LIMITS.md](LIMITS.md)).
- Hosted CI and cross-platform verification (Linux/macOS native builds).
- Python/JS/Go-style package registry, semver and lockfile work; web bundling/code-splitting; server-side streaming/SSE/WebSockets.
- Documentation fixes, examples, editor grammars and tests.

Roadmap items have no promised dates. If you plan a large change, open an issue first so the approach can be agreed before you write code. Security issues: please report privately to the maintainer rather than opening a public issue with exploit details. BloodScript has not been security-audited; do not use it for production secrets or payments.

## License

By contributing, you agree that your contributions are licensed under the MIT License in [LICENSE](LICENSE).
