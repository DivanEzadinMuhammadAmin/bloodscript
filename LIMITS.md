# BloodScript — Known Limits

Last updated: 2026-12-26 (after Phase 15, brand-icon/highlighter work and `.bhtml` tagged pages, 161/161 tests passing on Windows).

This file is the honest, complete inventory of current BloodScript limitations. Some are deliberate v1 scope, some are backend differences, and some are simply unverified.

## 1. Platforms & toolchain

- **Windows 11 x64 is the only fully verified platform** (161/161 tests: compiler, JS, web, WASM web, browser, e2e, server, tooling, `.bhtml`, hardening).
- **Linux:** only the Node-side suites were verified — 84/84 (`compiler` + `js-backend` + `web`) in WSL2 Ubuntu 24.04 with Node 26.12.1 downloaded into `/tmp`. **Native Blood builds, server binaries, WASM builds, browser tests and the remaining suites were not run on Linux** (WSL has no `clang` and `sudo` needs a password).
- **macOS:** completely untested (no machine).
- Pinned to Blood **v0.0.23** (upstream commit `f3fc22cb`, toolchain `blood-0.0.23`), which is pre-alpha with no backward-compatibility promise; upgrading may break generated Blood or the runtime (v0.0.23 upgraded 2026-12-26: 161/161 tests pass on Windows; Linux/macOS native builds still untested on this machine).
- Native builds need Blood + Clang/LLVM on `PATH` or `BLOODSCRIPT_BLOOD`/`BLOOD_CC`. Database servers need `blood pkg lock` with network access or a warm Blood package cache (first build ~1 minute).
- No installer or published package; launcher is `bin\bloodscript.cmd` + `scripts\env.ps1`, or `node src/cli.ts`.
- No CI configuration is currently present.

## 2. Language core & type system

- **Not implemented:** `undefined`, `typeof`, `class`, `for...in`, destructuring, spread, default parameters, rest parameters, labeled `break`/`continue`, `switch` fallthrough, `continue` crossing a `switch`, optional chaining `?.`, null-coalescing assignment `??=`, regex, bitwise operators, `**`, `delete`, `Date` objects, generators, `async` iterators, `try`/`finally`, multiple catch arms, error objects/classes.
- **Narrowing is limited:** only simple `if (x != null) { ... }` (then branch) and `if (x == null) { ... } else { ... }` (else branch). No narrowing through `&&`/`||`, early returns, ternaries, loops or assignments. A narrowed variable, and its fields/elements, are **read-only** inside that branch.
- **No contextual optional coercion in object literals:** `let o: { x: number? } = { x: 1 }` is a type mismatch; the value must already be `number?`. Optional wrapping works for variables, assignments, returns, arguments, arrays, `push`/`unshift`, `map.set`, and ternary/array literals.
- **Nested optional edge cases:** `find` on `T?[]` and `Map<string, T?>.get` produce an internal nested optional (`(T?)?`), which a single `??` will not unwrap.
- **Functions:** only top-level `function` declarations (no nested `function`); top-level function names are never values; arrows cannot annotate their return type; no overloading, generics, type aliases, enums, interfaces or nominal types; no `any`/casts/unions beyond `T?`; no structural function subtyping beyond exact signatures.
- **Function types** `(x: T) => R` exist for annotations, but optional/array-of-function type syntax is awkward (no grouping parentheses in types), and **stored function values only work on the JavaScript backend** — Blood rejects them with a `--backend js` hint.
- **Parameters are read-only:** assigning to a parameter or mutating arrays/objects/maps passed as parameters is rejected. `for...of` bindings, `catch` bindings and `const` are read-only too.
- **Top-level variables are invisible inside functions in strict native mode** (pass them as parameters); they are visible as globals only in web and server modes.
- No expression-context assignment/`++`/`--`; they are statement-only.
- No way to read script CLI arguments, stdin, environment (strict mode) or set process exit codes from a script; no `console.error`.
- No integer/float literal exponent/hex/binary/underscore syntax; no implicit numeric conversion; no truthiness coercion (conditions must be boolean).
- `==`/`!=` only on matching primitives and optional-vs-`null`; no array/object/map/set equality.
- Bare `let x = null` is rejected (needs `T?` annotation); an all-null array needs an annotation; empty arrays need an annotation where the element type cannot be inferred.

## 3. Runtime semantics & backend differences

- **Numbers:** Blood uses `i64`; JS backend uses doubles. JS integers are only exact to 2^53; Blood literals/arithmetic are 64-bit (strict native traps on some overflow/div-by-zero; server mode wraps and guards).
- **Out-of-bounds indexing:** Blood strict traps; server mode records a fault (`500`) and returns a default; JS returns `undefined` typed as `T` (can become `NaN`).
- **Strings:** `length` and offset-based methods (`slice`, `charAt`, `indexOf`, `padStart`/`padEnd`, `repeat`) count **UTF-8 bytes on Blood** and **UTF-16 code units on JS** — only ASCII is identical. `charAt` returns the whole UTF-8 scalar at a byte offset on Blood. `toUpperCase`/`toLowerCase` map ASCII only on Blood. No string indexing (`s[0]`), no Unicode normalization, no regex.
- **Float formatting:** matches JavaScript for ordinary values via `bs_f64_text`; extreme magnitudes/scientific notation may differ on Blood.
- **Value semantics** (deep clones) for strings, arrays, objects, maps, sets and optionals; `Json`, `Promise` and `Element` are references. Cloning can be expensive for large aggregates.
- **`console.log` and templates** only accept `number`, `float`, `string`, `boolean`; arrays, objects, maps, sets, optionals and `Json` cannot be printed/interpolated (use `JSON.stringify`/`json*`).
- **Optional exceptions only:** `throw` accepts a string; caught errors are strings; no stack traces, no error types. `try/catch` on Blood catches BloodScript errors (`BsThrow`) only, not Blood runtime failures/`IoError`.
- On Blood an uncaught error exiting `main` is a runtime failure; in server handlers it becomes a logged `500` fault.
- **Arrays:** `push` takes exactly one argument; no `splice`, `fill`, `flat`, `copyWithin`, `length` assignment, spread, or negative indexing. `join`/`indexOf`/`includes`/natural `sort` only for primitive element types. `reduce` requires an initial value. `findIndex` returns `-1`. Iterating with `for...of` only works on arrays, not strings/maps/sets.
- **Array callbacks on Blood:** only inline arrows passed directly to the method; `forEach` callback must return `void`; `return` inside a loop or `switch` inside an inline callback is rejected; stored callbacks are rejected. JS backend supports stored closures/function parameters with normal lexical capture.
- **`Map`/`Set`:** keys/elements are `string` only; no literals (use `mapNew()`/`setNew()` with a type annotation); no `for...of` iteration or `forEach`; only `keys()`/`values()` are defined, sorted ascending on both backends; no map/set equality; not JSON-serializable. Optional values inside maps hit the nested-optional edge.
- **`Json`:** accessors only (`jsonText`, `jsonNumber`, `jsonBool`, `jsonLength`, `jsonAt`, `jsonField`, `jsonHas`, `jsonKeys`, `jsonIsNull`); no iteration protocol, no JSON-pointer path in the language (`req.json` is server-only); `JSON.stringify` does not serialize `Map`, `Set`, `Element`, `Promise` or function values; `\u` surrogate pairs are not combined on Blood; integers beyond i64 fall back to float on Blood; `JSON.parse` silently returns null `Json` for malformed input (never reports why).

## 4. Standard library gaps

- **Math:** no `log`, `exp`, `log2`, `log10`, `asin`, `acos`, `atan`, `atan2`, `hypot`, `sign`, `cbrt`, `clamp`, `PI`/`E` constants; `min`/`max` take exactly 2 args; `random()` has no seeding/control.
- **Time:** only `nowMs()` and `dateText(ms)` (UTC `"YYYY-MM-DD HH:MM:SS"`); no `Date` objects, local time, timezone handling, parsing, month/day arithmetic or sleep.
- **Strings:** no `substring`, `substr`, `lastIndexOf`, regex replace/match, `localeCompare`, `normalize`, `codePointAt`; `replace`/`split` use literal strings only; `trim` has no character-set argument; no `format`/printf.
- **Arrays:** `concat` takes one array; no `.at()`, `.entries()`, `.keys()`, `splice`, `fill`, `flat`; no multi-arg `push`/`unshift`; `sort` only primitive natural order or comparator (stable insertion sort on Blood); no array equality.
- **Maps/Sets:** no `Map.forEach`, no Set union/intersection/difference; only sorted `values()`.
- **I/O & system:** strict scripts have no file I/O, stdin, stdout formatting or env; server has only `fileRead`/`fileWrite`, bytes helpers, `env()` snapshot; web has fetch/storage (see below). `bytes` type exists only in server mode.
- `parseInt` is base-10 whole-string only; `parseFloat` accepts decimal/exponent whole-string only; no `isNaN`/`isFinite`, no `Infinity`/`NaN` literals.
- `assert`/`assertEq` exist only in test mode; no general `panic`/exit builtin.

## 5. Modules & packages

- **Native bundling (strict + server):**
  - Only relative imports starting `./`/`../` ending `.bs`/`.bloodscript`, or bare package imports on native builds.
  - Exports are implicit: top-level functions and `const` only; top-level `let` stays private; no `export` lists, `export default`, re-exports, namespace imports, dynamic `import()`.
  - Cycles, duplicate/conflicting imports and nested (non-top-level) imports are compile errors.
  - Dependency top-level statements run before the importer; all modules merged into one program with `__modN_` prefixes; only unprefixed entry functions are WASM-exported.
  - No source maps across modules; dependency diagnostics carry `[module]` text prefixes, and in the LSP they publish against the entry URI. Runtime errors don't map back per module.
  - No lazy loading, tree-shaking, or shared server/browser module compilation.
- **Packages (`bloodscript.json` + `bloodscript pkg`):** local path dependencies only. No registry, download, semantic version resolution, lockfile, checksums, transitive dependency resolution (each manifest's own nearest deps are resolved), workspace overrides or publishing. Package names must be lowercase `[a-z][a-z0-9_-]*`. Directory entries require own manifest `entry` or `index.bs`/`index.bloodscript`. Subpath imports must be `.bs`/`.bloodscript` and cannot escape the package directory.
- **Web modules:** native ES modules only; relative specifiers inside project root, `.bs`/`.bloodscript` required; no dynamic imports, default exports, re-exports or package imports (clear error pointing to native builds). `bloodscript emit --target js` is single-file and does not resolve imports. WASM web rejects imports.

## 6. Server mode

- **HTTP:** plain HTTP/1.1 only; no TLS (use reverse proxy), HTTP/2, WebSockets, SSE, chunked request bodies, pipelining, `Expect: 100-continue`, response streaming, ranges, caching headers or compression.
- **Concurrency model:** one process, worker pool (`WORKERS` 1–64, default 16), shared state behind a single global mutex. Request handling/state/DB work is serialized under that lock (network I/O overlaps; CPU-heavy handlers or slow DB queries block other requests). No multi-instance shared state/sessions.
- **Limits/config:** environment only (`PORT`, `WORKERS`, `IDLE_TIMEOUT_MS`, `READ_TIMEOUT_MS`, `MAX_BODY_BYTES`, `LOG_REQUESTS`, `SHUTDOWN_TOKEN`, `SESSION_TTL_SECONDS`); no per-route limits; default body limit 1 MiB; whole body buffered in memory; no handler timeout; slowloris read timeout is the only request-time guard.
- **Fault containment:** only division/modulo by zero, integer overflow (wraps), and array index reads/writes. Other Blood traps (memory exhaustion, some std operations, malformed edge runtime calls, DB package traps not caught) can still abort the process — run under a supervisor. Cannot catch Blood runtime faults with `try/catch`. No rollback of side effects/DB changes on fault.
- **Database:** SQLite only via Blood `sql` + `sql.sqlite`; all parameters are strings (no typed int/bool/null binding; `NULL` needs `COALESCE`); transactions only as whole `dbScript` scripts (no begin/commit across calls); all DB calls under the global state lock; first build needs network/package cache.
- **Sessions/security:** sessions in memory per process (lost on restart), signed HMAC but **not encrypted**, one token per session (CSRF not rotated), fixed scrypt interactive cost (~75 ms per hash/verify), no rate limiting, no built-in auth/HTTPS/security headers/CORS; cookie options are literal-only; default 24 h sliding expiry.
- **Uploads/bytes/files:** `multipart/form-data` only, buffered in memory up to `MAX_BODY_BYTES`, not saved to disk automatically, no multipart/mixed or progress; `bytes` is server-only; text file helpers are UTF-8; `static()` serves one directory per call and rejects `..`/directories.
- **`.bhtml` tagged pages:** `<?blood> ... <blood?>` code blocks, `<?blood= expr <blood?>` HTML-escaped echo, `<?blood!= expr <blood?>` raw echo; everything else is literal HTML/CSS/JS sent to the browser. `page("views/x.bhtml")` is server-only, requires a string literal path, and can only be called inside functions (not at the top level). Pages are compiled into the server executable and checked together with `server.bloodscript`, so they can use `req`/`res`/`session`/`csrf*`/`db*`, server globals/functions and partials (`page("views/part.bhtml")`; cycles and missing files are compile errors). Limits: functions, imports and top-level declarations (`route`, `static`, `listen`, `dbOpen`) cannot be declared inside a page; echo accepts only `string`/`number`/`float`/`boolean` (arrays/objects/maps/optionals are compile errors — use `JSON.stringify`); raw echo is unescaped (only for trusted markup / JSON into inline JS); literal `<?blood>` / `<blood?>` text inside code blocks or inline JS strings is treated as a tag delimiter; there is no `.bhtml` formatter, linter, doc generator or granular hot reload (a page change needs a rebuild — ~seconds with Blood); pages are buffered as one string (no streaming), and the old `{{ }}`/`{% %}` `render()` templates remain the only alternative for data-object templates (a page cannot be passed to `render`). Syntax errors/type errors in page code map to `.bhtml` positions, but runtime stack traces still do not map back.
- **Routing/templates:** literal `{param}` segment patterns only (no regex/glob/catch-all patterns); handler must be a zero-parameter `void` top-level function; no middleware; route order matters. Templates support only `{{ field }}`, `{{{ raw }}}`, `{% if %}`/`else`/`endif`, `{% for item in items %}`/`endfor` with dotted paths/nested loops — no expressions, filters, includes, inheritance or formatting. `render` data must be an object literal; template paths resolve relative to the entry file directory.
- **Top-level declarations:** `route`/`static`/`listen`/`dbOpen` are compile-time declarations (literal args where noted); top-level variable initializers cannot reference other top-level variables or stateful server builtins; all other top-level statements run once at startup; env is a startup snapshot; graceful drain is only via `POST /__shutdown` with the token (not signals).
- `req.json(path)` reads raw text/number/bool/null/paths only; no full typed request-body parser (use `JSON.parse(req.body())` for general JSON); `req.query`/`req.form` return single strings; uploads via `req.file` only.

## 7. Web mode

- **JavaScript backend:**
  - Browser APIs are JS-web-backend only and subset-limited: `fetch` accepts only 1 or 4 args and returns `{ ok, status, text }` (no headers, `json()` method, streaming, abort, credentials, FormData, custom request headers beyond content type).
  - `async`/`await` only inside declared async functions (return type must be `Promise<T>`); `Promise` is opaque — no `Promise.all/race/then/catch/finally`, no top-level await; statement-position async calls are fire-and-forget with logged rejections.
  - Timers/routing/SSE/WebSocket/event handlers must be **named top-level functions** (0 params or one `Event`), not closures, even though the JS backend supports closures elsewhere; handler captures aren't possible; `clear*` IDs are numbers.
  - `localStorage`/`sessionStorage` are string-only sync helpers (silent failures); no IndexedDB/Cookies API from browser code.
  - `Event` is a fixed normalized snapshot (type, key, targetId, value, data, checked, shift/ctrl/alt/meta, clientX/Y, button + preventDefault/stopPropagation); no other DOM event fields.
  - `Element` handles cover only the listed API; no `window`/`document` objects, `dataset`, style object, `querySelector` on handles, canvas/WebGL/audio, custom events beyond listener names, `requestAnimationFrame` or Web Workers. Missing `dom.find` handles are silent no-ops; id-based `dom.*` throws on missing IDs.
  - Routing is only `hashGet/hashSet/onHashChange`, `pathGet/pushPath/replacePath/onPopState` — no router, guards or params; history routing needs a server fallback.
  - SSE has one handler per connection, no headers/reconnect control beyond `EventSource`; WebSocket has no binary frames/subprotocols/headers/custom reconnect; no server-side SSE/WS.
  - Web modules are native ESM (one file per module); no bundling, tree-shaking, code splitting, minification, source maps or asset pipeline. Dev server compiles on request, injects live reload, returns diagnostics as HTTP 500.
- **WASM web backend** seriously lags the JS backend: rejects **all Phase 12 browser APIs** (`async`/`await`, `Promise`, `fetch`, timers, storage, routing, SSE/WS, `JSON`/`Json`, `Event`, `Element`, imports) and **all Phase 13 additions** (arrows/callbacks, `switch`, `do...while`, `try/catch/throw`, optionals/`null`/`??`, `Map`/`Set`, new array/string/Math/time helpers). Mutable globals must be `number`/`float`/`boolean`; `const` globals must be constant expressions; zero-param `(): void` handlers only; string getters capped at 4096 bytes; classic `dom.*` only.
- Browser tests only cover Chromium via Playwright (skipped automatically if Playwright is absent); Firefox/Safari/mobile untested.

## 8. Strict native Blood backend

- Top-level variables aren't visible in functions; no env/argv/stdin/files; no async/concurrency in the language; no reflection/FFI (only generated `@export` WASM wrappers for scalar, effect-free functions).
- Exported WASM functions: scalar `number`/`float`/`boolean` params and scalar/`void` return only; anything using stdio, throwing, random, clock, optionals, maps, sets, JSON, arrays/objects/functions is excluded; loader converts number ↔ BigInt.
- Stored closures/function values rejected; return inside loop/switch inside callbacks rejected; `continue` crossing `switch` rejected; unreachable/dead `try` is stripped.
- No source maps/debug info mapping back to BloodScript; generated Blood is only visible via `bloodscript emit`.

## 9. Tooling

- **`fmt`:** no line wrapping; does not add/remove semicolons or reorder imports/fields; template literal interiors untouched; block comments reindented heuristically; block-vs-object brace classification is heuristic; no configuration/plugins/ignore files; formats whole files only (no range formatting).
- **`lint`:** only 3 rules (`unused-variable` local `let`/`const` incl. for-init; `unused-import`; `unreachable-code`). No type-aware rules, no unused functions/params/top-level vars, no style rules, no autofix, no disable comments/config.
- **`test`:** discovers only `*.test.bs`/`*.test.bloodscript` (explicit files always run); no hooks, async tests, timeouts, retries, snapshots, coverage, watch mode or parallel file runs; handlers must be top-level zero-arg `void`; only `assert`/`assertEq` (primitives only — no deep equality); `console.log` inside tests interleaves; tests in imported modules also run; TAP-like output only; no mocking/isolation between files (each file is a process).
- **`doc`:** top-level functions and `const` only; only comments immediately above using `///` or `/** */`; unannotated consts show no type; no inferred signatures, cross-links, HTML, search, overloads, or private/public filtering.
- **`new`:** four templates only (`script`, `web`, `server`, `package`); refuses non-empty dirs; no git init/dependency install options.
- **`pkg`:** local path deps only; no registry/version constraints/lockfile/checksums; web bare imports unsupported.
- **Syntax highlighting:** regex-based TextMate grammar (VS Code, Shiki) plus Prism.js and highlight.js v11 grammars cover tokens, not types, and have no semantic/user-symbol awareness (no LSP semantic tokens, no context-aware highlighting). Doc-comment tags inside `///`/`/** */` are not separately highlighted. The VS Code extension also ships a `text.html.bhtml` grammar for `.bhtml` (HTML + embedded BloodScript inside `<?blood>`/`<?blood=`/`<?blood!=` tags; it includes the built-in `text.html.basic` grammar for HTML/CSS/JS); the Prism/highlight.js/Shiki material covers single-language BloodScript only, not mixed `.bhtml`. The grammars are not packaged for Sublime Text/Neovim/tree-sitter or any marketplace. Prism/highlight.js are validated structurally in tests and were smoke-tested manually against Prism 1.29 and highlight.js 11.11; Shiki usage is documented only (not executed in repo tests). GitHub.com still renders `.bs`/`.bloodscript` as plain text: the GitHub Linguist submission kit is prepared but **not submitted**, `.bs` is already owned by Bikeshed/Bluespec BH/BrighterScript there (only `.bloodscript` is proposed), and acceptance requires real-world usage thresholds BloodScript does not meet yet.
- **Editor extension:** syntax/config/snippets + minimal LSP client only (diagnostics, formatting, completion, symbols), plus the brand icon and Seti-based file icon theme for `.bs`/`.bloodscript`/`.bhtml`. `.bloodscript` files that use server built-ins (or start with `// @server`) are diagnosed in server mode; `.bhtml` pages are checked with the nearest `server.bloodscript`/`server.bs` program (or standalone with a synthetic dbOpen) and diagnostics map to `.bhtml` lines/columns, publishing under the page URI. Limits: server-mode detection is a heuristic; LSP formatting/document symbols/completion are not `.bhtml`-aware (HTML tag structure is ignored, formatting returns nothing useful); standalone pages with no nearby server file cannot resolve server globals/functions; pages not referenced by the server are checked standalone. Requires `bloodscript` on `PATH` or `bloodscript.path`; not published to the marketplace; no hover, go-to-definition, references, rename, signature help, code actions, inlay hints, semantic tokens, multi-root/workspace config; completion isn't context-aware; dependency diagnostics report at the entry URI with `[rel]` prefix; untitled buffers get basic parse/lint only.
- **`lsp`:** stdio only, full document sync, no cancellation/progress/formatting options/code actions; single-file diagnostics model limitations above.
- **`repl`:** single-line only (no multiline continuation); strict-mode rules (no imports/web/server builtins; top-level variables not visible inside functions); JS backend semantics (numbers are doubles, not Blood `i64`); only printable single expressions auto-print (arrays/objects/optionals/maps are silent); runtime errors roll back the transcript but side effects already executed stay; no history persistence, `:load`, tab completion or editor integration.
- **Build/run:** no incremental/cached CLI build for native, no watch mode for scripts/tests/server, no profiler/debugger, no source maps, no error stack traces, no minifier/bundler for web.
- **Hardening tests/soak:** deterministic fuzz counts are bounded (250 token streams, truncation prefixes, 4×12 whitespace perturbations, 30 valid + 21 invalid JSON cases); no coverage-guided fuzzing of the compiler/Blood codegen/server HTTP parser, no sanitizers; soak is a 1500-request single localhost run — a stability smoke, **not** a memory-leak/endurance certification.

## 10. Ecosystem not built yet

- Package registry, semantic versions, lockfile, downloads.
- Docs website generator, self-hosting (compiler is TypeScript on Node 26), code-split web bundles, server-side SSE/WebSockets.
- Full Linux/macOS Blood toolchain, server binary, WASM and browser verification.
- Repository/workspace-level tooling (monorepo links, dependency overrides), editor marketplace packaging, GitHub Linguist acceptance (submission kit prepared, not submitted), debugger/profiler integration, watch mode, and long-duration soak/leak campaigns.
- Production SaaS essentials: outbound HTTP client from server handlers (payments/email/webhooks), background jobs/queues, multi-instance sessions/state, PostgreSQL/MySQL adapters, rate limiting/security headers/CORS, typed/mainstream auth (OAuth, email verification, password reset), streaming and large uploads.

## 11. Publishing readiness notes (GitHub)

- The project is not initialized as a git repository yet; `.gitignore` is already in place (excludes `toolchain/`, `vendor/`, build outputs, databases and generated uploads).
- `vendor/blood` is a nested git checkout (contains its own `.git`) and `toolchain/blood-0.0.23` contains ~208 MB of Windows binaries/std-lib packs; together the folder is ~430 MB. Exclude them (or use a submodule/Git LFS/releases) rather than committing them directly.
- Keep the root `LICENSE` (MIT, upstream Blood attribution) and do not publish generated databases/uploads/secrets.
- Treat the project as **alpha / experimental** in the GitHub description and README; it is not production-ready or security-audited.
