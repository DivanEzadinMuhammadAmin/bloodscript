# Server Mode (Phase 11 - server v1.1, plus Phase 13 language features)

BloodScript server mode compiles a `.bloodscript` program through Blood into a **native HTTP/1.1 server executable**. It is PHP-style server-side rendering — HTML templates are rendered on the server, routes return HTML/JSON/bytes — but the server is an ahead-of-time compiled native binary with no interpreter per request. Phase 11 adds SQLite persistence, multipart uploads and binary responses, password hashing, CSRF tokens, signed expiring sessions, fault containment, timeouts, request logging and graceful shutdown.

```powershell
bloodscript build examples/server/notes/server.bloodscript --target server -o notes-server.exe
.\notes-server.exe                                   # serves on the port from listen(8080); PORT env overrides it

bloodscript build examples/server/journal/server.bloodscript --target server -o journal.exe
.\journal.exe                                        # SQLite + accounts + uploads full-stack demo

bloodscript serve examples/server/notes/server.bloodscript --port 8080   # build + run in one step
```

Static files, templates, databases (`journal.db`) and `uploads/` are resolved relative to the process working directory, so run the server from the project folder. Programs that use the database pull in Blood's pure-Blood `sql` + `sql.sqlite` packages automatically (the CLI runs `blood pkg lock` for you; the first build needs network access or a warm `%LOCALAPPDATA%\blood\pkgs` cache).

## Project layout

```
examples/server/notes/            examples/server/journal/
├─ server.bloodscript             ├─ server.bloodscript     SQLite + accounts + uploads + CSRF + /boom
├─ views/index.html               ├─ views/index.html
└─ public/style.css               ├─ public/style.css
                                  └─ uploads/               avatars saved here (bytes)
```

## Writing a server

```js
// server.bloodscript
const title = "Notes";
let notes: string[] = [];                         // top-level variables are shared server state

function home(): void {
    const body = render("views/index.html", { title: title, count: notes.length, notes: notes, hasNotes: notes.length > 0 });
    res.html(body);                               // 200 text/html
}

function apiList(): void {
    res.json("[]");                               // application/json
}

function apiAdd(): void {
    const text = req.form("text").trim();         // application/x-www-form-urlencoded field
    if (text.length == 0) {
        res.status(400);
        res.json("{\"error\": \"text is required\"}");
        return;
    }
    notes.push(text);
    res.redirect("/");                            // 302 Location: /
}

function hello(): void {
    const name = req.param("name");               // from /hello/{name}
    res.text("Hello, " + name + "!");
}

route("GET", "/", home);
route("GET", "/api/notes", apiList);
route("POST", "/api/notes", apiAdd);
route("GET", "/hello/{name}", hello);
static("/assets", "public");
listen(8080);
```

### Top-level declarations (compile-time)

| Call | Meaning |
| --- | --- |
| `route(method, pattern, handler)` | Registers a route. `method` is `"GET"`, `"POST"`, `"PUT"`, `"PATCH"`, `"DELETE"`, `"HEAD"`, `"OPTIONS"` or `"*"` (any); `pattern` starts with `/` and may contain `{name}` parameters (`/hello/{name}`); `handler` is the name of a top-level `function handler(): void`. First matching route wins (routes are tried before `static`). A `GET` route also serves `HEAD` (headers with `Content-Length`, no body). |
| `static(prefix, dir)` | Serves files from directory `dir` (relative to the working directory) under URL prefix `prefix` for `GET`/`HEAD`. `..` is rejected, content type is chosen from the extension (HTML, CSS, JS, JSON, SVG, XML, CSV, text, PNG, JPEG, GIF, WebP, AVIF, ICO, WOFF, WOFF2, TTF, OTF, PDF, WASM, MP3, MP4, WebM, OGG, WAV, ZIP; anything else `application/octet-stream`). Files are read as **bytes**. |
| `listen(port)` | Default listening port (default `8080`). `PORT` environment variable overrides it at runtime. |
| `dbOpen(path)` | Opens a SQLite database file (relative to the working directory) for the built-ins below. Must be called once, at the top level. |
| any other top-level statement | Runs once at startup, before the listener accepts (e.g. `dbScript("CREATE TABLE ...")`, `loadNotes()`). |

`method`, `pattern`, `prefix`, `dir` and the `dbOpen` path must be string literals. Top-level variable initializers must be literals/simple expressions — they cannot reference other top-level variables or call stateful server built-ins (`dbExec`, `session.*`, `csrf*`, …); put that logic in a function or a top-level statement.

### Database (SQLite)

`dbOpen("journal.db")` at the top level makes three built-ins available. Parameters are always passed separately from the SQL text as `string[]` and are bound with `?` placeholders (never interpolated), so user input cannot change the SQL.

| Function | Result |
| --- | --- |
| `dbScript(sql)` | Runs a multi-statement SQL script (e.g. `CREATE TABLE ...`, or `BEGIN IMMEDIATE; ...; COMMIT;`). Returns `true`, or `false` if any statement failed. |
| `dbExec(sql, params)` | Runs one statement with bound `?` parameters. Returns the number of changed rows, or `-1` on any SQL error (the error is contained, not a crash). |
| `dbQuery(sql, params, rowShape)` | Runs a `SELECT` and returns an array of objects shaped by the `rowShape` object literal, e.g. `dbQuery("SELECT id, name FROM items WHERE qty > ? ORDER BY id", [req.form("min")], { id: 0, name: "" })`. Returns `[]` on any SQL error. |

```js
dbOpen("journal.db");
dbScript("CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, pw TEXT NOT NULL)");

function add(): void {
    const n = dbExec("INSERT INTO items(name, qty) VALUES(?, ?)", [req.form("name"), req.form("qty")]);
    if (n < 0) { res.status(500); res.text("insert failed"); return; }
    res.status(201);
    res.json("{\"changes\": " + n + "}");
}

function list(): void {
    const rows = dbQuery("SELECT id, name, qty FROM items ORDER BY id", [], { id: 0, name: "", qty: 0 });
    let out = "[";
    let i = 0;
    while (i < rows.length) {
        if (i > 0) { out += ", "; }
        out += "{\"id\": " + rows[i].id + ", \"name\": " + jsonString(rows[i].name) + ", \"qty\": " + rows[i].qty + "}";
        i++;
    }
    res.json(out + "]");
}
```

- **Row shape:** the object literal lists the columns you want and their types (`0` number/integer, `0.0` float, `""` string, `false` boolean). It must match the selected columns by name (SQLite column affinity converts bound text parameters for `INTEGER`/`REAL` comparisons, so `WHERE id = ?` with `"1"` works). Selected columns not in the shape, or `NULL` in a non-nullable field, make the query fail (`[]`); wrap nullable columns with `COALESCE(col, '')` / `COALESCE(col, 0)`.
- **Transactions:** use `dbScript` with `BEGIN IMMEDIATE; ...; COMMIT;` — a failing statement rolls the whole script back; statements in it cannot take `?` parameters. Individual `dbExec`/`dbQuery` calls are single atomic statements; there is no begin/commit state between separate calls (the pooled writer connection is returned after each call).
- **Engine:** `sql.sqlite.Open` from Blood's `sql` / `sql.sqlite` packages over `pkg/bsqlite` (a pure-Blood SQLite 3 reader/writer): WAL journal mode, `synchronous = NORMAL`, `foreign_keys = ON`, prepared-statement cache. Workers share the one database layer; database calls run under the server state lock, so requests are serialized while touching state or the database.
- **Build requirement:** a server that calls `dbOpen` (or any `db*` built-in) gets a generated `package.blood` with `Dep { name: "sql" }`, `Dep { name: "sql.sqlite" }` and a `Grant` for `bsqlite`; `bloodscript build/serve` runs `blood pkg lock` before `blood build`. Servers without database calls stay std-only.
- SQL errors are recoverable: `dbExec` → `-1`, `dbQuery` → `[]`, `dbScript` → `false`; check the result where the distinction matters.

### Request built-ins (inside handlers / functions they call)

| Function | Result |
| --- | --- |
| `req.method()` | `"GET"`, `"POST"`, ... |
| `req.path()` | URL path without the query string |
| `req.query(name)` | URL-decoded query parameter (`""` if absent) |
| `req.form(name)` | URL-decoded `application/x-www-form-urlencoded` body field, or a multipart text field (`""` if absent) |
| `req.param(name)` | Route pattern parameter (`"{name}"`), URL-decoded |
| `req.header(name)` | Header value, case-insensitive (`""` if absent) |
| `req.body()` | Raw request body text (UTF-8 with lossy replacement of invalid bytes) |
| `req.cookie(name)` | URL-decoded cookie value from the `Cookie` header (`""` if absent) |
| `req.json(path)` | Value at a JSON body path like `"text"`, `"user.name"`, `"items.0.code"` (see below) |
| `req.file(name)` | `bytes`: the uploaded file part of a `multipart/form-data` body (`bytesLen(data) == 0` when absent) |
| `req.fileName(name)` | Original filename of the uploaded part (`""` if absent) |
| `req.fileType(name)` | Content type the browser sent for the uploaded part (`""` if absent) |

### Response built-ins

| Function | Effect |
| --- | --- |
| `res.status(code)` | Sets the status code for a later `res.html/text/json/bytes` (default 200) |
| `res.header(name, value)` | Adds a response header |
| `res.cookie(name, value)` | Adds `Set-Cookie: name=value; Path=/; HttpOnly; SameSite=Lax` |
| `res.cookie(name, value, options)` | Same, with literal options: `{ secure: true, httpOnly: true, sameSite: "Lax"\|"Strict"\|"None", maxAge: 3600, path: "/app" }` (defaults: `secure: false`, `httpOnly: true`, `sameSite: "Lax"`, no `Max-Age`, `path: "/"`) |
| `res.clearCookie(name)` | Adds `Set-Cookie: name=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax` |
| `res.html(body)` | Responds with `text/html; charset=utf-8` |
| `res.text(body)` | Responds with `text/plain; charset=utf-8` |
| `res.json(body)` | Responds with `application/json; charset=utf-8` (you pass the JSON text) |
| `res.bytes(data, contentType)` | Responds with raw bytes (`bytes` value) and the given content type |
| `res.redirect(url)` | Responds `302 Found` with `Location: url` |
| `res.redirect(url, status)` | Responds with the given redirect status, e.g. `res.redirect("/", 303)` (303 See Other after a form POST) |

### JSON helpers

- **General JSON (Phase 13, every mode):** `JSON.parse(text): Json`, `JSON.stringify(value): string` (sorted keys, floats formatted like JavaScript) and the `jsonText/jsonNumber/jsonBool/jsonLength/jsonAt/jsonField/jsonHas/jsonKeys/jsonIsNull` accessors work in server handlers exactly as in strict/web programs (see `docs/spec-v0.1.md` §9b). On Blood they are backed by a generated `BsJson` enum parser/serializer; invalid JSON parses to a null `Json` value. `JSON.stringify` supports scalars, optionals, arrays, typed objects and `Json` values.
- **`jsonString(s)`** (available in every mode, all backends): returns the JSON-escaped string literal for `s`, including the surrounding quotes — `jsonString("a\"b")` → `"a\"b"`. On the Blood backends it escapes `" \ \n \r \t` and other control characters (`\u00XX`); the JavaScript backend uses `JSON.stringify`. Use it to build JSON safely:
  ```js
  res.json("{\"added\": " + jsonString(text) + ", \"count\": " + notes.length + "}");
  ```
- **`req.json(path)`** (server mode): reads a value from a JSON request body by dotted path. Each path segment descends into an object field (`"user.name"`) or, when the current value is an array, indexes it with a number (`"items.0.code"`, `"items.1"`). String values are decoded (including `\" \\ \/ \n \r \t \b \f` and `\uXXXX` to UTF-8); numbers, booleans and `null` are returned as their raw text (e.g. `"42"`, `"true"`); an object or array value is returned as its raw JSON text. Returns `""` when the path is missing or the body is malformed. The notes example accepts both form posts and JSON posts:
  ```js
  let raw = req.form("text");
  if (req.header("content-type").contains("json")) {
      raw = req.json("text");
  }
  ```

### Uploads and the `bytes` type

`bytes` is a server-mode value type for raw byte buffers (it cannot be printed, interpolated or compared with `==`). It is produced by `req.file`, `fileReadBytes` and `bytesFromText`, stored in variables/parameters/objects/arrays like any other value, and consumed by `res.bytes`, `fileWriteBytes` and the helpers below.

| Function | Result / effect |
| --- | --- |
| `bytesLen(data)` | number of bytes |
| `bytesAt(data, index)` | byte value `0..255` at `index`, or `-1` when out of range |
| `bytesToText(data)` | UTF-8 text of the bytes (invalid sequences become U+FFFD) |
| `bytesFromText(text)` | bytes of the UTF-8 string |
| `bytesBase64(data)` | standard Base64 text (e.g. for data URLs) |
| `fileReadBytes(path)` | `bytes` of the file (`bytesLen == 0` when it cannot be read) |
| `fileWriteBytes(path, data)` | writes bytes to `path`; returns `true`/`false` |
| `res.bytes(data, contentType)` | sends the bytes as the response body |

**Multipart uploads:** when a `POST` body has `Content-Type: multipart/form-data; boundary=...`, the server parses every part (binary-safe, up to the request body limit) before the handler runs. Text fields are read with `req.form(name)`; files with `req.file(name)` / `req.fileName(name)` / `req.fileType(name)`. Only the single `boundary=...` parameter form is understood; `multipart/mixed`, quoted boundaries with escaped quotes and nested multipart are not supported.

```js
function upload(): void {
    const user = session.get("user");                        // your own rule for who may upload
    if (user.length == 0) { res.status(401); res.text("log in first"); return; }
    const data = req.file("photo");
    if (bytesLen(data) == 0) { res.status(400); res.text("no file"); return; }
    if (!req.fileType("photo").startsWith("image/")) { res.status(415); res.text("only images"); return; }
    const saved = fileWriteBytes("uploads/" + user + ".bin", data);   // server-chosen path, not the client's filename
    if (!saved) { res.status(500); res.text("could not store the upload"); return; }
    res.text("saved " + bytesLen(data) + " bytes for " + req.fileName("photo"));
}
```

Validate uploaded filenames before using them in paths — better still, store uploads under a server-chosen name (the journal example stores `uploads/<username>.bin`).

### Sessions

Cookie-backed session storage, in-memory per server process:

| Function | Meaning |
| --- | --- |
| `session.get(key)` | Value stored for this browser session (`""` if absent) |
| `session.set(key, value)` | Stores `value` under `key`; creates the session if needed, extends its expiry and re-issues the `BSSID` cookie with a sliding expiry |
| `session.destroy()` | Deletes all values of this session and expires the `BSSID` cookie (`Max-Age=0`) |

```js
function visits(): void {
    let count = parseInt(session.get("visits"));
    count += 1;
    session.set("visits", `${count}`);
    res.text(`Visits in this session: ${count}`);
}
route("GET", "/visits", visits);
```

- **Cookie format:** `BSSID=<32 hex sid>.<unix expiry>.<64 hex HMAC-SHA256>`; `Path=/; HttpOnly; SameSite=Lax`. The HMAC is computed with a random 256-bit per-process secret over `sid|expiry`, and compared in constant time. A cookie whose sid, expiry or signature was tampered with (or that expired) is treated as "no session" and a fresh session is created on the next `session.set`.
- **Expiry:** sliding, **24 hours** by default; set `SESSION_TTL_SECONDS` to change it (minimum 1). `session.get` stops returning data once the expiry has passed.
- **Garbage collection:** every 128th `session.set` sweeps expired sessions out of the in-memory maps.
- **Storage:** values live in a `Map<str, str>` inside the shared (mutex-protected) server state, so all workers see them. They are lost when the server restarts, and each process has its own store (run one process per app or use sticky sessions). The cookie is signed but not encrypted — never put secrets in it (values never leave the server anyway).
- `session.set` values are visible to `session.get` immediately, in the same request.

### Security helpers

| Function | Meaning |
| --- | --- |
| `hashPassword(password)` | Hashes a password with scrypt: returns `"scrypt$15$8$1$<salt hex>$<hash hex>"` (interactive parameters: N=2^15, r=8, p=1, 32-byte key, 16-byte random salt via `std.sys.Random`). About 75 ms per call on a typical machine — deliberately slow against brute force. |
| `verifyPassword(password, stored)` | Recomputes scrypt with the parameters/salt from `stored` and compares in constant time (`std.crypto.ct_eq`); `false` for malformed hashes. Output is byte-identical to Node's `crypto.scryptSync` for the same parameters (verified in the tests). |
| `csrfToken()` | Returns the session's CSRF token (32 hex chars), generating and storing it on first use — sets the session cookie if the browser has none. Put it in a hidden form field. |
| `csrfCheck(token)` | Constant-time comparison of `token` against the current session's CSRF token (`false` without a session/token). |

```js
function page(): void {
    const token = csrfToken();
    res.html(`<form method="post" action="/save"><input type="hidden" name="csrf" value="${token}">...</form>`);
}
function save(): void {
    if (!csrfCheck(req.form("csrf"))) { res.status(403); res.text("bad csrf token"); return; }
    // ... change state ...
    res.redirect("/", 303);
}
```

The token is bound to the session id, so a token from another browser/session is rejected. There is no rate limiting or account lockout built in — add it at the proxy or in your handlers.

### Files and persistence

| Function | Effect |
| --- | --- |
| `fileRead(path, fallback)` | Reads a UTF-8 text file; returns `fallback` if it cannot be read |
| `fileWrite(path, text)` | Writes UTF-8 text to `path` (creates/truncates; failures are ignored) |
| `fileReadBytes(path)` | Reads a file as `bytes` (empty when unreadable) |
| `fileWriteBytes(path, data)` | Writes `bytes` to `path`; returns `true`/`false` |

Paths are relative to the server's working directory. The notes example persists its notes to `notes.txt` (one note per line): `loadNotes()` runs once at startup (top-level statement, before the listener accepts) and `saveNotes()` after every change. The journal example uses SQLite (`journal.db`) for structured data and `uploads/` for avatar bytes (create the directory before first use). Back up the database file (plus `-wal`/`-shm` if present) and upload directories together in production.

### Error handling and fault containment

Blood's runtime traps (division by zero, out-of-bounds indexing, integer overflow, …) **cannot be caught** — a trap aborts the process with exit code 101. The server generator therefore keeps traps out of generated handler code instead of trying to catch them:

- **Integer arithmetic wraps** (like two's-complement / 64-bit) in every generated user function and template — `9223372036854775807 + 1` becomes the minimum integer instead of trapping.
- **Division and modulo** by zero (and `MIN / -1`) go through checked runtime helpers that set a request fault (`"division by zero"` / `"division overflow"`) and return 0 so execution can continue safely.
- **Array reads** `xs[i]` are bounds-checked against `i >= 0 && i < xs.length`; **writes** `xs[i] = v`, `xs[i] += v`, `xs[i]++` are checked the same way. An out-of-range index sets the fault `"index out of range"`. Impure index expressions (e.g. `xs[parseInt(s)]`) are evaluated once through a checked helper.
- **When a fault is recorded** the request finishes with `500 Internal Server Error` (`text/plain`), any response the handler already wrote is discarded, and a log line `[bs] 500 <METHOD> <path> (<fault>)` is printed; the server keeps serving. A handler that already changed state or the database before the fault keeps those changes — the fault does not roll back side effects.
- **Recoverable errors are values, not faults:** SQL errors (`dbExec` → `-1`, `dbQuery` → `[]`, `dbScript` → `false`), missing files, malformed request JSON (`req.json` → `""`) and failed `fileWriteBytes`/`verifyPassword`/`csrfCheck` (`false`) never produce a 500 by themselves.
- **BloodScript `try/catch/throw` (Phase 13):** `throw "message"` raises a BloodScript error (a Blood failure `BsThrow { msg }`) that `try { ... } catch (e) { ... }` catches across function calls inside the handler; the caught value is a `string`. An uncaught `throw` from a route handler is caught by the generated dispatch wrapper, recorded as a request fault with that message, and the request finishes as `500 Internal Server Error` (logged `[bs] 500 <METHOD> <path> (<message>)`). `try/catch` cannot catch Blood runtime traps (those are prevented by the guards above).
- **Not guarded:** very large shifts, `Math.abs` of the minimum integer, string byte-boundary slicing in runtime helpers, memory exhaustion, and any trap inside a `db*`-generated Blood helper that is not covered by `try/catch` (the SQLite package reports errors through its `sql.Error` result type, which is caught). Until Blood gains catchable traps, exotic operations can still abort the process; run the server under a supervisor (systemd/NSSM/Task Scheduler) so it is restarted.

A handler that returns without responding produces `404 Not Found` (or `405 Method Not Allowed` with an `Allow` header when the path matches a route registered for a different method). Unknown paths answer `404 Not Found`; unmatched methods on `static` paths answer 404.

### State and functions

- Top-level `let`/`const` declarations are shared across all requests (the server is one long-running process). Scalars, strings, arrays, objects and `bytes` are all allowed.
- A top-level initializer cannot reference another top-level variable or call stateful server built-ins (use literals and object/array literals; the check reports an error).
- Functions that touch globals, `req`/`res`/`session`/`csrf*` or need fault guards take the extra `mut st: BsState` / `mut rq: BswCtx` parameters automatically; nothing extra to declare. `console.log(...)` prints to the server's stdout.
- `Math`, string methods, `parseInt`/`parseFloat` and the rest of the standard library work as usual. Phase 13 language features work in server mode: inline arrows and array pipelines (`map/filter/reduce/forEach/some/every/find/findIndex/sort`), `switch`, `do...while`, `try/catch/throw`, optional types (`T?`, `??`, `null` checks and narrowing), `Map<string, V>`/`Set<string>`, `JSON` values and the new string/Math/time helpers. Stored function values are rejected on the Blood backend with a hint naming `--backend js`. `Math.random()` and `nowMs()` add the needed `std.sys.Random`/`std.sys.Clock` capabilities automatically.
- **Modules:** server files can `import { ... } from "./lib.bs"`; `bloodscript serve/server build` bundles every imported module into the server program (dependency functions/globals are prefixed `__modN_`, shared modules load once, cycles/missing exports are compile errors). `render(templatePath, data)` paths still resolve relative to the entry file's directory.
- `env(name)` returns the value of an environment variable **as read at startup** (`""` if unset). The snapshot lives in the shared state, so `env()` works in handlers without any extra capability; changing the environment requires a restart.

## HTML templates

`render(templatePath, data)` compiles the template at build time and returns the rendered HTML string. `data` is an object literal (or object-typed expression); its structural type is checked against every placeholder in the template.

```html
<h1>{{ title }}</h1>
{% if hasNotes %}
<ul>{% for note in notes %}<li>{{ note }}</li>{% endfor %}</ul>
{% else %}
<p>No notes yet.</p>
{% endif %}
```

| Syntax | Meaning |
| --- | --- |
| `{{ field }}` | HTML-escaped interpolation (`& < > " '` are escaped) |
| `{{{ field }}}` | raw, unescaped interpolation |
| `{% if field %}...{% else %}...{% endif %}` | boolean field condition (`else` optional) |
| `{% for item in items %}...{% endfor %}` | loop over an array field; inside the loop `item` is the element (scalar) or an object whose fields are accessed as `item.name`; loops can nest |

Field paths are dotted (`user.name`) and resolve against the data object or an enclosing loop variable. Type errors, unknown fields and syntax errors are reported at compile time as `template views/index.html:LINE:COL: ...`. Templates compile to Blood functions that build the page with a preallocated string (`out.push(...)`); nothing is parsed per request. Numbers/floats/booleans interpolate via Blood's string interpolation; strings are escaped with `bsw_html_escape`.

## BHTML pages (`.bhtml`) — PHP-style HTML with BloodScript islands

A `.bhtml` file is HTML with embedded BloodScript:

```html
<?blood>
const rows = dbQuery("SELECT id, text, done FROM tasks ORDER BY id", [], { id: 0, text: "", done: 0 });
<blood?>
<h1>Tasks (<?blood= rows.length <blood?>)</h1>
<ul>
  <?blood> for (const row of rows) { <blood?>
    <li class="<?blood= row.done == 1 ? "done" : "" <blood?>"><?blood= row.text <blood?></li>
  <?blood> } <blood?>
</ul>
<p><?blood!= "<b>raw</b> " + page("views/part.bhtml") <blood?></p>
```

| Tag | Meaning |
| --- | --- |
| `<?blood>` ... `<blood?>` | BloodScript statements, executed on the server at that point in the page; produces no output itself |
| `<?blood=` expr `<blood?>` | Echo an expression with HTML escaping (`& < > " '`) — safe default for user data; works in attributes too |
| `<?blood!=` expr `<blood?>` | Echo raw, unescaped (for trusted markup or JSON passed to inline JS) |
| anything else | Literal HTML/CSS/JS copied to the response |

- **Usage:** `page("views/board.bhtml")` in a server handler returns the rendered HTML string, e.g. `function board(): void { res.html(page("views/board.bhtml")); }`. The path must be a string literal ending in `.bhtml`, is resolved relative to the entry file directory (same as `render`), and `page` can only be called inside functions. It is server-only (other modes report the server-mode hint).
- **How it compiles:** at build time the page is turned into a top-level BloodScript function (`__bs_page_...(): string`) that appends HTML pieces to an output string, and is checked/emitted together with `server.bloodscript`. The page body can therefore use `req`, `res`, `session`, `csrfToken()`, `csrfCheck()`, `dbOpen`/`dbQuery`/`dbExec`/`dbScript`, `JSON`, top-level globals and functions from the server program, and call `page("views/partial.bhtml")` for partials. Pages are compiled once into the native executable — nothing is interpreted per request, and no JavaScript is generated.
- **Control flow across HTML:** `if` / `for` / `while` blocks can open in one `<?blood>` block and close in another; variables declared in a block stay visible in later blocks of the page (they are locals of the generated page function). Code is line-mapped, so checker errors report `views/board.bhtml:LINE:COL`.
- **Restrictions:** functions, imports and top-level server declarations (`route`, `static`, `listen`, `dbOpen`) cannot be declared inside a page — keep them in `server.bloodscript` (pages are function bodies, and BloodScript has no nested functions). Echo expressions must be `string`, `number`, `float` or `boolean`. `page()` paths must be literals. Missing pages, cycles (`A -> B -> A`), unclosed tags and empty echoes are compile errors. Literal `<?blood>` / `<blood?>` text inside code or inline script strings is interpreted as a tag delimiter (same caveat as PHP's `?>`).
- **Editor support:** `.bhtml` files get their own VS Code language/grammar (HTML + CSS/JS highlighting, BloodScript inside the tags) and an icon. `bloodscript lsp` checks `.bhtml` pages with the nearest `server.bloodscript`/`server.bs` (or standalone), maps diagnostics to `.bhtml` lines/columns, and publishes page diagnostics under the page's URI. It also detects server-mode `.bloodscript` files (top-level server built-ins or a `// @server` comment) so they are diagnosed in server mode instead of strict mode. LSP formatting/document symbols/completion inside `.bhtml` are not page-aware yet (diagnostics only).
- **Old templates stay supported:** `render("views/x.html", { ... })` with `{{ field }}`, `{{{ raw }}}`, `{% if %}`, `{% for %}` continues to work for simple data-driven templates; `.bhtml` is the full-language page format.

## Runtime behavior (v1.1 - concurrent workers, timeouts, shutdown, logging)

- Minimal HTTP/1.1 server written in generated Blood over the standard library (`std.sys.Net`, `std.sys.Poll`, `std.sync`, `std.tasks`) plus `sql`/`sql.sqlite` for database programs — **no TLS**.
- **Concurrent workers:** the generated `main` creates the shared state once (`Shared<Mutex<BsState>>`, initialized from the top-level globals, the environment snapshot, the session secret and any top-level startup statements) and spawns a pool of worker tasks with `fork` inside a structured `scope` (Blood's `PoolTasks`, `WORKERS` threads, default 16, 1–64). The listening socket is set non-blocking; each worker polls it (`std.sys.Poll`, 100 ms slices) and accepts a pending connection when one is ready — no worker blocks in `accept`, so shutdown is noticed promptly.
- **Shared state safely:** each request is parsed, dispatched and fault-checked while holding the state mutex (`Shared.with_mutex<BsState, (Vec<u8>, bool)>`); the response bytes are built inside the lock and sent outside it. Keep-alive bookkeeping happens per connection in the worker.
- **Keep-alive:** HTTP/1.1 connections are persistent by default (`Connection: keep-alive`); a request with `Connection: close`, or an HTTP/1.0 request without `Connection: keep-alive`, gets `Connection: close` and the connection is closed after the response. **Idle timeout:** while waiting for the next request on a pooled connection the worker polls with the `IDLE_TIMEOUT_MS` budget (default **5 s**, 100 ms steps so shutdown is noticed); idle connections are closed. Connections close immediately after a 500 faulted response is still sent normally (`keep-alive` preserved unless the client asked to close).
- **Read timeout (slowloris):** the whole request head + body must arrive within `READ_TIMEOUT_MS` (default **10 s**); each `recv` waits in ≤100 ms poll slices against one deadline for the request, so a client that sends a byte every few seconds is disconnected after the budget, not kept alive per byte.
- **Body size limit:** requests whose `Content-Length` (or received bytes) exceed `MAX_BODY_BYTES` (default **1 MiB** = 1048576) get `413 Payload Too Large` with `Connection: close`; the server briefly drains the rest of the upload (bounded) so the 413 is not lost in a TCP reset. `Content-Length` bodies only — no chunked request decoding, no HTTP pipelining.
- **HEAD / 405:** `GET` routes also serve `HEAD` (same headers and `Content-Length`, empty body); static files support `HEAD` too. If the path matches a route but no method matched, the response is `405 Method Not Allowed` with an `Allow` header listing the registered methods (plus `HEAD` for `GET` routes); otherwise `404 Not Found`.
- **Request logging:** set `LOG_REQUESTS=1` (or `true`/`yes`/`on`) to print one line per request to stdout: `[bs] GET /path 200 0ms`. Faulted requests also log `[bs] 500 <METHOD> <path> (<fault>)` regardless of `LOG_REQUESTS`.
- **Graceful shutdown:** set `SHUTDOWN_TOKEN` to enable `POST /__shutdown` (header `X-Shutdown-Token: <token>`, constant-time compared). The response is `200 shutting down`; the state gets a stop flag, the connection closes, every worker finishes its in-flight request, notices the flag within ~100 ms (in the listener poll, a keep-alive idle wait, or a slow request read) and exits, the main scope joins the pool and the process exits with code **0**. Wrong/missing tokens (or `SHUTDOWN_TOKEN` unset) return `404`. `/__shutdown` is reserved in that case. `SIGINT`/Ctrl+C and service-manager termination stop the process immediately (no drain) — use the shutdown endpoint, or the service recipes in [deployment.md](deployment.md), when you need draining. While the stop flag is set, responses to in-flight requests still go out but carry `Connection: close`.
- **Static files** are read as bytes (`Fs.read`) and served with byte-exact `Content-Length`; `res.bytes` responses and binary uploads use the same byte path (request bodies are kept as raw bytes alongside the text view).
- **Environment variables** (all read once at startup): `PORT` (overrides `listen`), `WORKERS` (1–64, default 16), `IDLE_TIMEOUT_MS` (default 5000), `READ_TIMEOUT_MS` (default 10000), `MAX_BODY_BYTES` (default 1048576), `LOG_REQUESTS`, `SHUTDOWN_TOKEN`, `SESSION_TTL_SECONDS` (default 86400). Application variables are available to handlers through `env("NAME")` (startup snapshot).
- Put a reverse proxy (Caddy/nginx) in front for TLS and multiple instances. Blood's own TLS is unaudited and not used here; the server speaks plain HTTP only.

## Benchmark (honest numbers)

`npm run bench:server` builds a minimal server (one `res.text` route, one template route, 16 workers) and compares it with an equivalent Node.js `http` server and PHP's built-in server (`php -S`, PHP 8.5.4, opcache on) on the same machine, 1.5 s per run, localhost, 2026-12-25 (three runs; numbers vary by ±20% run to run). These numbers were measured on the **v0.3** runtime (before Phase 11's fault guards, logging checks and byte-path changes); the script has not been re-run for v1.1 — expect the same order of magnitude, and treat the table as a direction, not a guarantee:

```
BloodScript server binary: ~451 KB
Cold start to first response:  BloodScript ~20 ms   Node.js ~75 ms   PHP ~59 ms

KEEP-ALIVE (pooled connections, requests/sec):
endpoint           conc   BloodScript (native)   Node.js http   PHP built-in server
GET /text          1      8324–9564              1647–1925      1052–1291
GET /text          16     10859–13295            1769–2713      1719–2528
GET / (template)   1      8042–10641             1166–2135      942–1465
GET / (template)   16     9788–14047             2177–2795      2203–2842

CONNECTION: CLOSE (one request per TCP connection, conc 8):
GET /text          8      2504–2612              2614–2678      2435–2507
GET / (template)   8      2691–2725              2701–2776      2585–2659
```

Verdict: under connection-per-request all three land in the same ~2.5k req/s band (TCP setup dominates). With **keep-alive**, the native BloodScript server pulls ahead in this synthetic localhost benchmark — roughly **4–6× the throughput of the Node.js server and PHP's built-in server** (8–14k vs 1.6–2.9k req/s) — because requests on pooled connections skip connection setup and run as compiled native code with compiled templates. Caveats: synthetic endpoints, localhost, PHP here is its **built-in development server** (not PHP-FPM), the Node server is untuned, no database work is involved, and real workloads are usually dominated by databases or network I/O.

**BHTML page-rendering check (2026-12-26, server v1.1 / Blood 0.0.23).** A separate microbenchmark rendered a small `.bhtml` page on every request (20-item loop, 23 escaped echoes, `page("views/bench.bhtml")`, default 16 workers) and compared it with Node.js 26.12.1 `http` and PHP 8.5.4's built-in server doing the same work. Localhost, keep-alive, 1.5 s runs, 3 runs per cell (median), no database, zero failed requests, identical HTML:

```
endpoint: GET / (dynamic BHTML page)     conc 1             conc 16
BloodScript native + .bhtml              4,879 req/s        8,916 req/s
Node.js http                             5,047 req/s       10,539 req/s
PHP 8.5 built-in server (opcache on)       918 req/s        1,818 req/s

Cold start to first 200:  BloodScript ~25 ms   Node.js ~129 ms   PHP ~108 ms
```

On current builds a `.bhtml` page is roughly in the same league as a Node.js server (parity at concurrency 1; Node ~15-18% ahead at concurrency 16 in this run) and about **5x faster than PHP's built-in development server**. Do not read the older v0.3 table as a promise: server v1.1 does more per-request work (fault guards, state locking, logging) and this page does more rendering work than the old template. The actual task-board demo adds SQLite queries and form handling, which dominates for all three stacks; PHP-FPM behind nginx and a Node framework were not tested.

## Limits (v1.1 of server mode)

- Plain HTTP only, no TLS (use a reverse proxy — see [deployment.md](deployment.md)); no HTTP/2, no WebSockets, no chunked request bodies, no HTTP pipelining, no `Expect: 100-continue` handling.
- Limits are configurable via environment only (`IDLE_TIMEOUT_MS`, `READ_TIMEOUT_MS`, `MAX_BODY_BYTES`); there is no per-route limit config. `Content-Length` beyond the limit → 413; `Transfer-Encoding: chunked` requests are not decoded (treated as having no body).
- Database: SQLite via Blood's pure-Blood `sql`/`sql.sqlite` packages only (no PostgreSQL/MySQL adapters); parameters are strings only (SQLite affinity converts them; bind integers/booleans as text); `NULL` columns need `COALESCE` in the query for a non-nullable row shape; no begin/commit across separate calls (transactions = parameterless `dbScript` scripts); all database calls run under the global server state lock, so heavy queries serialize requests. First database build needs `blood pkg lock` to fetch/resolve the packages.
- Sessions are in-memory (lost on restart), per process, signed but not encrypted, sliding 24 h expiry by default; no remember-me, no server-side session listing. CSRF tokens are one per session (not rotated per request).
- `hashPassword` uses the interactive scrypt preset (N=32768, r=8, p=1) — about 75 ms per hash/verify here; for high-traffic logins tune at the reverse proxy/rate limiter or wait for parameter control.
- Fault containment covers division/modulo by zero, integer overflow (wraps), and array index reads/writes. Other traps (e.g. host memory exhaustion, some exotic `std` operations, `req.redirect`-like misuse is compile-checked) still abort the process; run under a supervisor.
- Uploads: `multipart/form-data` only, whole body buffered in memory up to `MAX_BODY_BYTES` (raise it if you accept larger uploads; it applies to all request bodies). Uploaded files are not written to disk automatically — call `fileWriteBytes` yourself. No multipart/mixed, no upload progress.
- `bytes` is server-mode only; there is no binary type in web mode or the JS backend. `fileRead`/`fileWrite` are UTF-8 text; binary goes through `fileReadBytes`/`fileWriteBytes`.
- Static files: one directory per `static()` call; no ranges, caching headers or compression; `..` and directory names are rejected, only files are served.
- `env()` is a startup snapshot. Server scripts cannot use `dom.*` (web mode) and vice versa; `req`/`res`/`session`/`route`/`listen`/`static`/`render`/`file*`/`db*`/`bytes*`/`env`/`hashPassword`/`verifyPassword`/`csrf*` exist only in server mode.
- Phase 13 limits on Blood apply here too: stored function values/closures are rejected (inline arrows in array methods work), `continue` cannot cross a `switch`, non-string `Map`/`Set` keys are rejected, and the JSON runtime has the same canonical sorted-key/float formatting and edge cases as strict Blood programs (see `docs/spec-v0.1.md` §10).
- Upstream Blood is pre-alpha: pin the toolchain (0.0.23 here) and re-run the tests when upgrading.

## Tests

`tests/server.test.ts` (16 tests): compiler output checks (state struct, routes, templates, workers/keep-alive/poller runtime, session/file helpers, DB manifest `sql` + `sql.sqlite` deps/grants, `@derive(sql.Row)` row structs + query helpers, `sql.Db` propagation, fault guards, uploads/bytes/security runtime, 500/405/shutdown/HEAD/413/logging runtime, `env()` snapshot), server-built-in validation errors (including bytes/db/security/cookie options/top-level initializer restrictions), template compiler (escapes, raw, if/else, nested loops, type/syntax errors), and end-to-end suites that build real server executables with Blood, start them and exercise HTTP:

- notes example: templates, form POST + redirect, JSON POST via `req.json` + `jsonString`, nested JSON paths, HTML escaping, route params + URL decoding, query/headers/raw body, cookies set/read/clear, **signed expiring sessions** (cookie format, sliding re-issue, forged sid/signature/expiry rejected, separate browsers separate sessions), custom status/headers, wildcard methods, static files, 405 + `Allow`, HEAD, 404/400.
- keep-alive: socket reuse across 5 requests, `Connection: close`, and the ~5 s idle timeout; 30 concurrent POSTs with distinct counts 1..30 plus concurrent page renders.
- SQLite app: CRUD with bound parameters (including an injection-looking value stored verbatim), 25 concurrent inserts across workers with no lost rows, transactions via `dbScript` (commit persists, failing script rolls back), SQL errors contained (`dbExec` → -1, missing table → `[]`) while the server keeps serving, **rows persisted across a restart**.
- production features app (short timeouts via env): binary multipart upload + `bytesBase64` + byte-exact `fileWriteBytes`/download via `res.bytes`/HEAD, static binary + HTML + HEAD, bytes builtins, `hashPassword`/`verifyPassword` **cross-checked against Node's `crypto.scryptSync`**, CSRF token/check flow (session-bound, wrong/missing/other-session token rejected), login → `session.get` in the same request → logout (`session.destroy`), cookie options + `res.redirect(url, 303)`, `env()` snapshot, handler faults → 500 with log line while the server keeps serving (division by zero, modulo, index read via impure expression, index write, out-of-bounds read/write, caught helper fault), overflow wraps, 413 body limit, slowloris disconnect (~1 s read timeout), idle keep-alive close (~700 ms), graceful shutdown (wrong token 404, right token 200 → exit code 0 in ~0.1 s, log lines) and restart persistence (upload file kept, env re-read, sessions in-memory gone).
- Phase 13 server test: bundled `import` module (`label`), `Map`, `JSON.parse`/`jsonField`/`jsonNumber`, inline array callbacks, `try/catch` around a throwing helper, `throw` inside a handler becoming a logged `500` fault, `switch` and `do...while` in routes.

Full suite: `npm run test:all` → **161 tests** (52 compiler + 6 Phase 13 + 13 tooling + 7 `.bhtml` + 8 hardening + 14 JavaScript backend + 18 web + 8 WASM web + 6 real-browser + 13 end-to-end through Blood + 16 server), about 90 seconds on this machine (server tests include one-time Blood builds; the SQLite package test includes a ~1 min pure-Blood package build). `jsonString` also runs in `examples/stdlib.bs` with byte-identical output on the Blood and JavaScript backends. `examples/server/journal` (SQLite + scrypt accounts + CSRF + avatar upload + `/boom`) is built and smoke-tested with the CLI.
