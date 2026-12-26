# BloodScript feature guide (detailed)

Detailed descriptions of BloodScript server mode, the web layer, tooling, hardening, the standard library and language semantics. For a one-page overview start with [overview.md](overview.md); for the spec see [spec-v0.1.md](spec-v0.1.md); for limits see [../LIMITS.md](../LIMITS.md).

## Server mode: PHP-style pages, compiled natively by Blood

```js
// examples/server/notes/server.bloodscript
const title = "Notes";
let notes: string[] = [];                          // shared server state

function home(): void {
    const body = render("views/index.html", { title: title, count: notes.length, notes: notes, hasNotes: notes.length > 0 });
    res.html(body);                                // server-rendered HTML template
}
function apiAdd(): void {
    const text = req.form("text").trim();
    if (text.length == 0) { res.status(400); res.json("{\"error\": \"text is required\"}"); return; }
    notes.push(text);
    res.redirect("/");
}

route("GET", "/", home);
route("POST", "/api/notes", apiAdd);
route("GET", "/hello/{name}", hello);
static("/assets", "public");
listen(8080);
```

- `bloodscript build file.bloodscript --target server -o server.exe` → a native executable containing BloodScript's generated HTTP/1.1 server (written over `std.sys.Net`, `std.sys.Poll`, `std.sync`, `std.tasks`). Database programs automatically add Blood's pure-Blood `sql` + `sql.sqlite` packages to the generated manifest (`blood pkg lock` runs for you); std-only servers need no packages. `bloodscript serve file.bloodscript [--port N]` builds and runs it; `PORT` overrides `listen(...)`.
- **Routes:** `route(method, pattern, handler)` with `{name}` params, `*` method wildcard, handlers `function h(): void`; `GET` routes also serve `HEAD`; wrong method on a matching path → `405` with `Allow`; unknown path → `404`.
- **Database (SQLite):** `dbOpen("journal.db")` at top level; `dbScript(sql)` (schema or `BEGIN IMMEDIATE; ...; COMMIT;` transactions → `boolean`), `dbExec(sql, params: string[])` (bound `?` parameters → changed rows or `-1`), `dbQuery(sql, params, { id: 0, name: "" })` (typed row objects → array, `[]` on error). SQL errors are values, not crashes; data survives restarts. See `examples/server/journal`.
- **Request:** `req.method()`, `req.path()`, `req.query(name)`, `req.form(name)` (urlencoded or multipart text field), `req.param(name)`, `req.header(name)`, `req.body()`, `req.cookie(name)`, `req.json(path)` (JSON body by path: `"text"`, `"user.name"`, `"items.0.code"`); uploads: `req.file(name): bytes`, `req.fileName(name)`, `req.fileType(name)`.
- **Response:** `res.status(code)`, `res.header(name, value)`, `res.cookie(name, value[, { secure, httpOnly, sameSite, maxAge, path }])`, `res.clearCookie(name)`, `res.html(body)`, `res.text(body)`, `res.json(body)`, `res.bytes(data, contentType)`, `res.redirect(url[, status])`.
- **JSON:** `jsonString(s)` (all modes/backends) returns the quoted, escaped JSON string — identical on Blood and JS backends; the notes example accepts both form posts and JSON bodies (`req.json` + `jsonString`).
- **Sessions:** `session.get(key)`, `session.set(key, value)`, `session.destroy()`. The `BSSID` cookie is **signed** (`<32 hex sid>.<expiry>.<HMAC-SHA256>` with a random per-process secret, constant-time checked), expires after `SESSION_TTL_SECONDS` (default 24 h, sliding), tampered cookies are rejected, and expired sessions are swept. In-memory per process.
- **Security:** `hashPassword(pw)` / `verifyPassword(pw, stored)` — scrypt (N=2^15, r=8, p=1, random salt), output matches Node's `crypto.scryptSync`; `csrfToken()` / `csrfCheck(token)` — per-session CSRF token for forms; cookie options include `secure`, `sameSite`, `maxAge`, `path`.
- **Uploads & binary:** a `bytes` type (server mode) with `bytesLen`, `bytesAt`, `bytesToText`, `bytesFromText`, `bytesBase64`, `fileReadBytes`, `fileWriteBytes`; multipart bodies are parsed binary-safely; static files are served as bytes with MIME types; `res.bytes` sends binary responses.
- **Templates:** `render("views/page.html", { ... })` — compiled at build time, type-checked against the data object: `{{ field }}` escaped, `{{{ field }}}` raw, `{% if %}...{% else %}...{% endif %}`, `{% for item in items %}...{% endfor %}` (nested loops supported).
- **Reliability & ops:** handler faults (division/modulo by zero, integer overflow wraps, out-of-bounds array index reads/writes) become `500 Internal Server Error` + a log line while the server keeps serving; slowloris read timeout (`READ_TIMEOUT_MS`, default 10 s); body limit (`MAX_BODY_BYTES`, default 1 MiB) → `413`; idle keep-alive timeout (`IDLE_TIMEOUT_MS`, default 5 s); `LOG_REQUESTS=1` request logging; `env("NAME")` startup snapshot; graceful drain via `POST /__shutdown` with `SHUTDOWN_TOKEN` (200 → exit code 0).
- **Concurrency:** a pool of workers (`WORKERS` env, default 16, 1–64) on Blood's `PoolTasks` via `fork`/`scope`; workers poll a non-blocking listener and share state through `Shared<Mutex<BsState>>`; HTTP/1.1 keep-alive connections are reused until the client closes, sends `Connection: close`, goes idle, or shutdown starts.
- **Deploying:** [docs/deployment.md](deployment.md) — Caddy/nginx TLS reverse proxy, systemd/NSSM/Windows Task Scheduler service recipes, graceful shutdown scripts, SQLite/upload backup notes, production checklist.
- **Examples:** `examples/server/notes` (templates, JSON, persistence, sessions) and `examples/server/journal` (SQLite + scrypt accounts + CSRF-protected forms + avatar uploads + `/boom` fault demo + `/health`).
- Guide, benchmark and limits: [docs/server.md](server.md). Measured on this machine on the v0.3 runtime (`npm run bench:server`, localhost, 1.5 s runs; not re-run after Phase 11's guards): with keep-alive, BloodScript's native server reached **~8–14k req/s vs Node.js ~1.6–2.8k and PHP's built-in server ~1–2.8k** (synthetic text + template endpoints), with the fastest cold start (~20 ms vs Node ~75 ms, PHP ~59 ms). With `Connection: close` all three sit in the same ~2.5k band. Caveats: synthetic endpoints, PHP is its built-in dev server (not FPM), Node is untuned — a direction, not a universal guarantee.

## Web development: two backends, one source (Phase 12 browser APIs)

```
examples/web/notes/                 examples/web/counter/
├─ index.html                      ├─ index.html
├─ style.css                       ├─ style.css
├─ app.bloodscript  (SPA)          └─ app.bloodscript  (counter, both backends)
└─ lib/format.bloodscript  (shared module)
```

| | `--backend js` (default) | `--backend wasm` |
| --- | --- | --- |
| Build output | `app.js` (+ imported module `.js` files) | `app.wasm` + `app.js` (JS glue) |
| App logic | JavaScript compiled by our JS backend | **WebAssembly compiled by Blood** (LLVM → wasm32) |
| DOM access | direct JS DOM calls | imported `env.host_*` functions implemented by the glue |
| Compile speed | instant | ~1–2 s per change |
| Feature set | full: async/await, fetch, JSON, timers, storage, events, element handles, routing, SSE/WS, imports | classic `dom.*` + zero-parameter `(): void` handlers (new APIs rejected with `--backend js` hints) |

- `bloodscript dev [dir] [--port 4321] [--entry app.bloodscript] [--backend js|wasm]` — serves the site, compiles `app.js` and imported modules on request, injects the module script tag + live reload, streams reload events when files change, returns compile errors as HTTP 500 diagnostics.
- `bloodscript web build [dir] [-o dist] [--backend js|wasm]` — static site in `dist/` (`index.html`, `app.js`, imported module `.js` files, assets; plus `app.wasm` on the WASM backend). `.bloodscript` sources are never shipped.
- **Web mode**: top-level `let`/`const` become module globals visible in functions; classic id-based `dom.*` API (`setText`, `getText`, `setHtml`, `setValue`, `getValue`, `setChecked`, `isChecked`, `addClass`, `removeClass`, `toggleClass`, `hasClass`, `setStyle`, `show`, `hide`, `setAttr`, `getAttr`, `dom.on(id, event, handler)`).
- **Async & network:** `async function u(): Promise<T>` / `await` (Promise-typed return required; missing `await` gets a hint; statement-position async calls log rejections); `fetch(url)` / `fetch(url, method, contentType, body)` → `Promise<{ ok, status, text }>`; `JSON.parse(text): Json`, `JSON.stringify(value): string` and `Json` accessors `jsonText/jsonNumber/jsonBool/jsonLength/jsonAt/jsonField/jsonHas/jsonKeys/jsonIsNull` (malformed input gives a null `Json`, never throws).
- **Timers & storage:** `setTimeout(ms, handler)`, `setInterval(ms, handler)`, `clearTimeout(id)`, `clearInterval(id)` (handlers are named top-level void/async-void functions); `localStorageGet/Set/Remove`, `sessionStorageGet/Set/Remove` (strings, exception-safe).
- **Event objects:** a handler may be `function h(event: Event): void` (or async `Promise<void>`). `event.type`, `event.key`, `event.value`, `event.checked`, `event.targetId`, `event.data`, `event.clientX/clientY/button`, `event.shiftKey/ctrlKey/altKey/metaKey`, plus `event.preventDefault()` / `event.stopPropagation()` — enough for form submits without reloads.
- **Element handles:** `dom.find(selector): Element`, `dom.findAll(selector): Element[]`, `dom.create(tag)`, `dom.append(parent, child)`, `dom.remove(el)`, `dom.clear(el)`, class/attr/value/checked helpers (`dom.textOf`, `dom.attrOf`, `dom.toggleClassOf`, …); properties `el.text` (safe textContent), `el.html` (raw innerHTML), `el.value`, `el.checked`, `el.id`, `el.hidden`; methods `el.append/remove/clear/on/addClass/removeClass/toggleClass/hasClass/attr/setAttr/show/hide`.
- **SPA helpers & realtime:** `hashGet/hashSet/onHashChange`, `pathGet/pushPath/replacePath/onPopState`, `sseOpen(url, handler)/sseClose(id)` (EventSource), `wsOpen(url, handler)/wsSend/wsClose` (relative `/ws` URLs resolve to `ws://`/`wss://`; events `open`/`message`/`close`/`error`).
- **Modules:** `import { helper, CONST as alias } from "./lib/format.bloodscript";` — every top-level function and `const` is exported; modules become native ES modules (entry `app.js`, modules at their relative `.js` path); cycles, missing exports and nested imports are compile errors; web/JS-backend only.
- **Real SPA example:** `examples/web/notes` — a notes front-end that fetches the BloodScript notes server's JSON API with `await fetch`, renders notes via element handles, submits the form without reloading (Event `preventDefault`), auto-refreshes every 5 s with `setInterval`/`clearInterval`, keeps a draft in `localStorage`, and imports a shared `lib/format.bloodscript`. Verified in real Chromium against the BloodScript-compiled notes server (via a same-origin proxy in the test).
- **WASM web backend** (`src/codegen_wasm_web.ts` + `src/webwasm.ts`): mutable globals become fields of a flat `BsState` struct; `const` globals are inlined; `dom.*`/`console.log` become `Host` host imports; handlers are exported as `@export("bs_h_<name>")`; Blood builds a `wasm32-unknown-unknown` cdylib. Restrictions: mutable globals must be `number`/`float`/`boolean`, `const` globals must be constant expressions, string getters read up to 4096 bytes; Phase 12 features are rejected with compile errors pointing at `--backend js`.
- Guide + API reference + backend details + limits: [docs/web.md](web.md). Verified in real Chromium (Playwright): counter on both backends (dev + production), the notes SPA against the real BloodScript server, and the full browser-API suite (events, handles, timers, storage, JSON, router, SSE, WebSocket, modules).

## Tooling & developer ecosystem (Phase 14)

```powershell
bloodscript fmt [paths...] [--check|--stdout]   # comment-preserving, idempotent formatter (4-space style)
bloodscript lint [paths...]                     # unused-variable, unused-import, unreachable-code
bloodscript test [paths...] [--backend blood|js] [--filter text]
bloodscript doc <paths...> [-o out.md]          # Markdown API reference from /// or /** */ doc comments
bloodscript new <dir> [--template script|web|server|package]
bloodscript pkg init | add <name> <path> | remove <name> | list
```

```js
// math.test.bs — run with `bloodscript test` (native Blood backend by default, or --backend js)
import { add } from "./lib.bs";

function testAdd(): void {
    assertEq(add(2, 3), 5, "add works");
}
test("add", testAdd);
```

- **Formatter:** token-based/comment-preserving; strings/templates verbatim; `string?`, `Map<string, number>`, `{ a: 1 }`, block indentation, trailing comments and blank lines normalized; `--check` exits 1 when files would change; `--stdout` previews one file.
- **Linter:** AST-only (works even with type errors), reports local unused variables, unused imports, and unreachable statements (after `return`/`throw`/`break`/`continue` or terminating branches); `_`-prefixed names and parameters are exempt.
- **Test runner:** discovers `*.test.bs`/`*.test.bloodscript`, bundles imports, runs each file on Blood (`--backend blood`, default) or Node (`--backend js`) with identical TAP-style output (`ok N - name`, `not ok N - name: message`, `1..N`, `# tests/# pass/# fail`, `# total: ...`), exits 1 on failures. Test-mode built-ins: `test(name, handler)` (top-level registration, handler is a zero-parameter void function), `assert(cond, msg)`, `assertEq(actual, expected, msg)` (numbers/floats/strings/booleans are checked and printed consistently on both backends); `--filter` selects tests by name substring. Outside test mode these names report a hint.
- **Docs:** `bloodscript doc` emits Markdown sections for top-level functions and `const`s with printed type signatures and `///`/`/** */` doc comments; multiple files separated by `---`.
- **Scaffolding:** `bloodscript new <dir> --template script|web|server|package` creates a runnable starter (script, web counter on the classic `dom.*` API, server with `/`, `/hello/{name}`, `/api/hello/{name}`, or a local package with manifest + test); refuses non-empty directories.
- **Local packages:** `bloodscript.json` holds `name`, `version`, `entry`, and `deps` (name → local path). `bloodscript pkg init|add|remove|list` manages it; the native bundler resolves bare imports (`import { greet } from "greetlib"`, `import { shout } from "greetlib/util/shout.bs"`) through the nearest manifest, using a directory package's own `entry` (or `index.bs`/`index.bloodscript`). Web projects keep relative imports (clear diagnostic for bare specifiers). Local path packages only — no registry/semver yet.
- **Editor tooling & syntax highlighting:** `editors/vscode/` contains a dependency-free VS Code extension (TextMate grammars `source.bloodscript` and `text.html.bhtml` for HTML + `<?blood>` islands in `.bhtml` pages, language configurations, snippets `fn`/`test`/`fori`/`tryc`/`route`/`///`, brand icon and Seti-based file icon theme mapping `.bs`/`.bloodscript`/`.bhtml`). The LSP client reports mapped diagnostics for `.bhtml` pages and checks server-mode `.bloodscript` files in server mode. The same BloodScript grammar drives Shiki, and matching Prism.js and highlight.js grammars live under `editors/`; see [editors/README.md](../editors/README.md). A prepared (not yet submitted) GitHub Linguist kit is in [editors/linguist/LINGUIST.md](../editors/linguist/LINGUIST.md).
- Full guide, design notes and limits: [docs/tooling.md](tooling.md). Tests: `tests/tooling.test.ts` (13 tests).

## Hardening, LSP/REPL & platforms (Phase 15)

- **Language server (`bloodscript lsp`)** — dependency-free stdio LSP: full document sync, live diagnostics (compile errors + lint warnings, unsaved-buffer overlays including imports), document formatting (`bloodscript fmt` style), top-level function/const document symbols, and completion for keywords/types/built-ins/user symbols. `editors/vscode/extension.js` is a small LSP client that starts it (`bloodscript.path` setting) and wires diagnostics, formatting, completion and symbols into VS Code.
- **REPL (`bloodscript repl`)** — line-oriented persistent session on the JavaScript backend + Node `vm`: declarations, functions, closures and mutations persist across inputs (top-level variables are migrated when adding functions shifts generated names), printable expressions print their value, `:help` / `:reset` / `:exit` commands, compile errors reported without polluting state and runtime errors roll back that input.
- **Fuzzing + property tests (`tests/hardening.test.ts`)** — deterministic seeded parser/checker fuzz over 250 random token streams, truncation fuzz over every prefix of a feature-rich program, formatter whitespace-invariance/idempotence property (4 programs × 12 perturbations), and JSON fuzz parity: 30 seeded valid JSON values (escapes, control chars, BMP unicode, floats, nested arrays/objects with unsorted keys) + 21 malformed inputs compiled and run on both Blood and JS against the expected canonical output. This caught and fixed `\b`/`\u` escaping in the Blood JSON string writers.
- **Server soak (`npm run soak:server`)** — `scripts/soak-server.ts` builds a small Blood server (`/ok` 200, `/data` 200 JSON, `/fault` guarded division → 500) and drives keep-alive mixed traffic with latency percentiles. Measured here: 1500 requests, concurrency 16, 211 ms, **7109 req/s**, 0 failures, p50 1.6 ms / p95 4.5 ms / p99 17.6 ms / max 21.5 ms (synthetic localhost; stability smoke, not a memory-leak certification).
- **Platforms:** Windows 11 verified with the full 161-test suite. Linux x64 verified for the Node-side suites in WSL2 Ubuntu 24.04 (Node 26.12.1): `compiler`, `js-backend`, `web` — **84/84 pass**. Native Blood builds/server/WASM on Linux and macOS were not run here (WSL has no clang and `sudo` needs a password; no macOS host).
- Limits/not done: no LSP hover/definition/rename, no multi-line REPL/editing/history, no package registry/semver, docs-site generator, self-hosting, code-split web bundles, or server-side SSE/WebSocket; imported-module diagnostics are reported at the entry file URI with the module name in the message.
- Details: [docs/hardening.md](hardening.md). Tests: `tests/hardening.test.ts` (8 tests), `npm run soak:server`.

## Standard library (v0.1, Phase 13)

- `Math.abs`, `Math.min`, `Math.max`, `Math.pow` (two floats), `Math.sqrt`, `Math.floor`, `Math.ceil`, `Math.round`, `Math.sin`, `Math.cos`, `Math.tan`, `Math.trunc`, `Math.random()` (`float` in `[0,1)`)
- `nowMs(): number` (epoch milliseconds) and `dateText(ms): string` (UTC `YYYY-MM-DD HH:MM:SS`)
- Strings: `.trim()`, `.trimStart()`, `.trimEnd()`, `.startsWith(p)`, `.endsWith(p)`, `.contains(p)`, `.indexOf(p)` (`-1` if absent), `.replace(from, to)`, `.split(sep)`, `.slice(start[, end])`, `.charAt(i)`, `.repeat(n)`, `.padStart(len, pad)`, `.padEnd(len, pad)`, `.toUpperCase()`, `.toLowerCase()`, `.length`
- Arrays: `.push(x)`, `.pop()` (`T?`), `.shift()` (`T?`), `.unshift(x)`, `.slice(start[, end])`, `.concat(other)`, `.reverse()`, `.indexOf(x)`, `.includes(x)`, `.join(sep)` (number/float/string/boolean arrays), `.sort()` / `.sort((a, b) => number)` (in place, stable), `.length`, indexing, `for...of`
- Array callbacks (inline arrows): `.map`, `.filter`, `.forEach`, `.reduce`, `.some`, `.every`, `.find` (`T?`), `.findIndex`
- `Map<string, V>`: `mapNew()`, `.get` (`V?`), `.set`, `.has`, `.delete`, `.clear`, `.keys()` (sorted), `.values()` (sorted-key order), `.size` — `Set<string>`: `setNew()`, `.add`, `.has`, `.delete`, `.clear`, `.values()` (sorted), `.size`
- `JSON.parse(text): Json` (null `Json` on malformed input), `JSON.stringify(value): string` (sorted keys, floats like JS, `None` → `null`) and `jsonText/jsonNumber/jsonBool/jsonLength/jsonAt/jsonField/jsonHas/jsonKeys/jsonIsNull` — available in every mode (strict, server, web)
- `parseInt(s)` / `parseFloat(s)` — whole trimmed string must be valid, otherwise `0`
- `console.log(...)`; identical behavior on the Blood, JavaScript and WASM web backends (the stdlib tour example is compared across backends). Floats print like JavaScript on Blood too (`2.0` → `2`).

Language additions: inline/stored arrows (`(x) => x * 2`), function types `(x: number) => number`, `switch`/`case`/`default` (no fallthrough), `do...while`, `try/catch/throw` (string errors), `T?` optionals with `null`, `??`, `== null`/`!= null` and `if (x != null)` / `if (x == null) else` narrowing, and multi-file `import` modules on native Blood (bundled with `__modN_` prefixes; web projects use native ES modules). See [docs/spec-v0.1.md](spec-v0.1.md).

## JavaScript interop

```js
// caller.mjs — calling BloodScript from JavaScript
import { fib, fibIter } from "./fib.mjs";           // fib.bs built with --target js
import { add, gcd, half, choose } from "./lib.mjs"; // lib.bs built for wasm32-unknown
console.log(fib(10), fibIter(30), add(2, 3), gcd(84, 36), half(5), choose(true, 7, 8));
```

- **JavaScript backend** (`--target js`): every `.bs` file becomes an ES module; runs its program body only when executed directly, exports every function under its original name, keeps BloodScript value semantics via `structuredClone`, truncating integer `/`.
- **WebAssembly exports** (`--target wasm32-unknown`): functions without stdio effects and with `number`/`float`/`boolean` (→ scalar or `void`) signatures are exported as `@export("bs_<name>")` wrappers; a `<name>.mjs` loader is generated next to the `.wasm`, converting `number` ↔ `BigInt` at the boundary.
- Details and limits: [docs/js-interop.md](js-interop.md).

### BloodScript v0.1 at a glance

- `let` / `const`, type inference, optional annotations, block scoping and shadowing
- Types: `number` (i64), `float` (u64), `string`, `boolean`, `T[]`, `T?` optionals, `Map<string, V>`, `Set<string>`, `Json`, structural object types `{ name: string, age: number }`, function types (JS backend), `void`
- Functions with typed parameters, return types, recursion, forward calls, automatic effect propagation
- Expressions: arithmetic, comparisons, `&& || ?? !`, ternary, `++`/`--`, compound assignment, string `+` (JS-style string + scalar joining), template literals, `console.log`, arrow functions
- Arrays, objects (structural, value semantics), `Map`/`Set`, control flow (`if`/`else if`/`else`, `switch`, `while`, `do...while`, `for`, `for...of`, `break`, `continue`), `try`/`catch`/`throw`
- Stdlib: `Math.*`, string/array methods, array callbacks, JSON + `json*` accessors, `parseInt`/`parseFloat`, `nowMs`/`dateText`
- Modules: native Blood bundling (strict + server) and native ES modules (web)
- Web mode: globals + typed `dom.*` API + named event handlers; two backends

Full details and limitations: [docs/spec-v0.1.md](spec-v0.1.md); complete limits inventory: [LIMITS.md](../LIMITS.md).

### Not in the language yet

`undefined` / `typeof` / `class` / `for...in`, regex, bitwise operators, exponent `**`, `Date` objects, optional chaining (`x?.y`), nested optional types (`T??`), non-string `Map`/`Set` keys, switch fallthrough, labeled break/continue, catching non-string errors, and stored closures/function values on the Blood backend (works on the JavaScript web backend). WASM web backend: mutable non-scalar globals and the Phase 12/13 additions (async/fetch/JSON/events/handles/modules, arrows/switch/do-while/try/optionals/Map/Set/new stdlib) are rejected with `--backend js` hints — see [docs/web.md](web.md). Server mode details are in [docs/server.md](server.md).

### Known semantic notes

- Strings, arrays, objects, maps and sets have **value semantics**: assigning or passing copies the value. Both backends implement this (Blood `.clone()`, JS `structuredClone`). `Element` handles, `Promise`s and `Json` values are references (not deep-copied).
- `string.length` is the UTF-8 byte length on Blood/WASM, UTF-16 code units on the JS backend; index-based string methods (`slice`, `charAt`, `indexOf`, `pad*`, `repeat`) count bytes on Blood and UTF-16 units on JS (same for ASCII). `toUpperCase`/`toLowerCase` map ASCII on Blood. `Map.keys()/values()` and `Set.values()` are sorted on both backends.
- Out-of-range array indexing traps on Blood (strict/CLI builds) instead of yielding `undefined`; **server mode** guards index reads/writes, division/modulo by zero and integer overflow (wraps) and turns violations into a `500` for that request.
- Conditions must be `boolean`; there is no truthiness coercion; no implicit `number` ↔ `float` conversion.
- `string + number` converts the number to text (like JavaScript); floats print like JavaScript on both backends (`2.0` → `2`), used by templates, `console.log`, string concatenation and `JSON.stringify`.
- JS backend numbers are doubles (safe integers to 2^53); the Blood backend uses checked `i64` (wrapping in generated server handlers).
- Web programs compile with the JS backend or the WASM web backend; strict Blood mode rejects `dom.*`/web globals with a hint, and the WASM web backend rejects the Phase 12 browser APIs and Phase 13 language additions with a hint to use `--backend js`.
- `JSON.parse` returns a null `Json` value for malformed text on both backends; `JSON.stringify` emits sorted object keys everywhere and `\u` surrogate pairs are not combined on Blood. On the Blood backend stored arrows/function-typed values are compile errors naming `--backend js`; inline arrows in array methods are compiled to inline loops (a `return` inside a loop or switch within a callback is rejected with a hint).
- In server mode an uncaught `throw` in a route handler becomes a request fault (`500`) like other guarded faults.
