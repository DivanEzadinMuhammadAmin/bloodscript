# Web Development with BloodScript (Phase 12 web layer + Phase 13 language)

A BloodScript web project is a static site plus one entry `.bloodscript` file, optionally with more `.bloodscript` modules imported from it:

```
my-site/
├─ index.html          your markup (ids on elements BloodScript controls)
├─ style.css           your styles (plain CSS)
├─ app.bloodscript     entry: state, DOM logic, events, fetch calls
└─ lib/format.bloodscript   optional shared module (import { ... } from "./lib/format.bloodscript")
```

BloodScript compiles `app.bloodscript` to `app.js` (an ES module, via the JavaScript backend), emits imported modules next to it as native ES modules, and injects `<script type="module" src="/app.js"></script>` into `index.html` unless the page already references `app.js`.

**Editor diagnostics:** `bloodscript lsp` (and `diagnoseFile`) checks web-mode files in web mode, not strict mode. A folder with `index.html` checks its web entry (the file `dev`/`web build` would pick: `app.bloodscript`, `main.bloodscript`, `index.bloodscript`, `app.bs`, `main.bs`, `index.bs`, or the folder's only `.bloodscript`/`.bs` file) with web mode enabled, so top-level state used in functions, `dom.*`, `Event`/`Element`, `Promise<T>` and `async`/`await` no longer produce false strict-mode errors. Files that call web APIs are recognized too; add a `// @web` comment to any other file or shared module that relies on web mode. Real type errors are still reported. A user-defined function whose name matches a server builtin (such as `render()`) does not switch the file into server mode.

```powershell
bloodscript dev examples/web/counter            # http://127.0.0.1:4321/
bloodscript dev examples/web/notes              # SPA demo (see "Full SPA example" below)
bloodscript web build examples/web/counter -o dist
```

- `bloodscript dev [dir] [--port 4321] [--entry app.bloodscript] [--backend js|wasm]`
  - serves `index.html` with the module script tag and a live-reload snippet injected;
  - compiles the entry **on every request** for `/app.js` (edit, save, the browser reloads);
  - compiles imported modules on request too: `lib/format.js` is served from `lib/format.bloodscript` (or `.bs`), while `.bloodscript`/`.bs` sources answer 404;
  - compile errors are returned as HTTP 500 with `app.bloodscript:line:col: error: ...` diagnostics (errors inside an imported module are reported at the import line as `module.bloodscript:line:col: error: ...`);
  - serves every other file in the folder (`style.css`, images, fonts, ...) as static files;
  - streams reload events on `/__bloodscript/events` (Server-Sent Events) when files in the folder change.
- `bloodscript web build [dir] [-o dist] [--entry app.bloodscript] [--backend js|wasm]`
  - writes a self-contained static site: `index.html` (script tag injected, no live-reload code), `app.js` (plus `lib/format.js` etc. for imported modules; `app.wasm` on the WASM backend), and all other project files copied over — **no `.bloodscript`/`.bs` sources are shipped**;
  - upload `dist/` to any static host.
- `bloodscript build app.bloodscript --target js -o app.mjs` (script mode: runs `main` only when executed directly, exports functions/consts for import; imported modules are written next to the output file) — also usable from Node.js.

## Two backends: JavaScript (default) and WASM (Blood)

| | `--backend js` (default) | `--backend wasm` |
| --- | --- | --- |
| Output | `app.js` (+ imported module `.js` files) | `app.wasm` + `app.js` (JS glue) |
| App logic runs in | JavaScript (compiled by `codegen_js.ts`) | **WebAssembly compiled by Blood** (`codegen_wasm_web.ts` → Blood → `wasm32-unknown-unknown` cdylib) |
| DOM access | direct JS DOM calls | imported `env.host_*` functions implemented by the glue |
| Compile speed | instant | ~1–2 s per change (Blood builds the wasm) |
| Features | everything in this document | classic `dom.*` by id + zero-parameter `(): void` handlers; the Phase 12 browser APIs and Phase 13 language additions (arrows/callbacks, `switch`, `do...while`, `try/catch/throw`, optionals/`null`/`??`, `Map`/`Set`, `JSON` values, new array/string/Math/time helpers, imports) are rejected with clear compile errors |

```powershell
bloodscript dev examples/web/counter --backend wasm
bloodscript web build examples/web/counter --backend wasm -o dist-wasm
```

### WASM web backend

How it works:

1. The compiler emits Blood source (`src/codegen_wasm_web.ts`):
   - mutable top-level globals become fields of a flat `@repr(C) struct BsState` (`count: i64`, ...);
   - `const` top-level globals are inlined at each use (constant expressions only);
   - every `dom.*` call and `console.log` becomes a call to the imported `extern service Host` (`Host.set_text`, `Host.get_value`, `Host.on`, `Host.log`, ...);
   - functions that touch globals take `mut st: BsState` as their first parameter; functions that call host imports carry `needs { bs_script.Host }`;
   - every function passed to `dom.on` gets an `@export("bs_h_<name>")` wrapper taking the state pointer, and `bs_main(st)` runs the top-level code (initializing globals, wiring events, first render).
2. Blood builds `main.blood` to a WebAssembly cdylib (`blood build bs_script.main --target wasm32-unknown-unknown --emit cdylib`; package: `ffi: Ffi { symbols: ["bs_*", "host_*"], common: Link { ld_flags: ["--allow-undefined"] } }`).
3. The generated glue (`app.js`, `WASM_WEB_GLUE` in `src/webwasm.ts`) fetches `app.wasm`, instantiates it with `{ env: { host_* } }`, implements each host function with real DOM calls (strings are UTF-8 slices in wasm memory; getters copy text into a wasm buffer), allocates the state struct with `blood_alloc(bs_state_size(), 16)`, calls `bs_main(statePtr)`, and sets `document.documentElement.dataset.bsReady = "1"` when ready. Event listeners call the exported `bs_h_*` wrapper with the state pointer.

Restrictions of the WASM web backend (reported as compile errors with line:col, telling you to use `--backend js`):

- **Mutable globals must be `number`, `float`, or `boolean`** (they live in the flat state struct). Use `const` for strings, arrays and objects — e.g. `const steps: number[] = [1, 5, 10];` works and is inlined.
- **`const` globals must be constant expressions**: literals, template literals of constants, arithmetic/logic, array/object literals of constants, or references to other `const` globals (no function calls, no mutable vars).
- String getters (`dom.getText`, `dom.getValue`, `dom.getAttr`) copy up to **4096 bytes** (UTF-8).
- **JavaScript-backend-only features** (rejected by the WASM backend): `async`/`await`, `Promise<T>`, `fetch`, timers, storage, routing helpers, SSE/WebSocket, `JSON` values, `Event`-parameter or async handlers, `Event` values, `Element` handles (`dom.find`/`dom.create`/element properties & methods), `import`s, and the Phase 13 language features (inline arrows and array callbacks, `switch`, `do...while`, `try/catch/throw`, optional types/`null`/`??`, `Map`/`Set`, `Math.pow`/`sin`/`cos`/`tan`/`trunc`/`random`, `nowMs`/`dateText`, the new array/string methods).

Everything else in web mode — classic `dom.*` semantics, zero-parameter handlers, error messages — is identical on both backends; the counter example is tested in a real browser on both (dev server and production build).

Tested examples: [`examples/web/counter`](../examples/web/counter) — a counter with step size, live greeting and theme toggle (both backends); [`examples/web/notes`](../examples/web/notes) — the Phase 12 SPA demo (JavaScript backend).

## Web mode

Web programs are compiled in **web mode** by the JavaScript backend (`dev`, `web build`, `--target js`). Web mode adds to BloodScript v0.1:

### 1. Top-level variables are module globals

```js
let count = 0;                 // global: every function can read and update it

function increment(): void {
    count += 1;
    dom.setText("count", `${count}`);
}
```

Top-level `let`/`const` declarations are initialized in source order when the page loads and are visible inside every function. (In strict/Blood mode — `run`, native builds, WASM — top-level variables stay local to the script entry and functions still cannot see them.)

### 2. `async` / `await` and `Promise<T>`

```js
async function load(): Promise<void> {
    const res = await fetch("/api/notes");
    if (!res.ok) { return; }
    const data = JSON.parse(res.text);
    count = jsonLength(data);
}

function refresh(): void {
    load();                    // fire-and-forget: rejections are logged with console.error, not left unhandled
}
```

- Declare async functions as `async function name(...): Promise<T>` (the `Promise<T>` return type is required; `async` without `Promise` and `Promise` without `async` are compile errors).
- `await expr` needs a `Promise<T>` and is only valid inside an `async` function; it evaluates to `T`. Calling an async function returns `Promise<T>`.
- In an async `Promise<T>` function, `return value` expects `T` (or the promise itself, for pass-through); `Promise<void>` needs no return. Forgetting `await` gives a hint: `got Promise<string> (did you forget 'await'?)`.
- An async call used as a statement is wrapped in a rejection logger automatically (`__bs_bg`). A promise stored in a variable or awaited in an async handler is handled normally.
- `Promise<T>` values are opaque: you can pass/store/await/return them, but not print them or access fields without `await`.

### 3. `fetch`

```js
const res = await fetch("/api/notes");                                    // GET
const post = await fetch("/api/notes", "POST", "application/json", JSON.stringify({ text: "hi" }));
```

- `fetch(url)` → `Promise<{ ok: boolean, status: number, text: string }>` — the response body is read as text before the promise resolves.
- `fetch(url, method, contentType, body)` → same; `method` is any HTTP method string (e.g. `"POST"`, `"PUT"`, `"DELETE"`), `contentType` sets the `Content-Type` header when non-empty, `body` is sent when non-empty (pass `""` for none).
- Network failures reject the promise; inside an `async` handler/`await` chain handle rejection with `async`/`await` + `__bs_bg` logging. The response object is a plain value: `res.ok`, `res.status`, `res.text`.
- Relative URLs work as usual in a browser. For cross-origin APIs configure CORS on the server or proxy `/api/*` on the same origin (the notes SPA test uses a small same-origin proxy).

### 4. JSON values (`JSON.parse`, `JSON.stringify`, `Json`)

`JSON` and `Json` values are available in **every mode** (strict Blood, server and web, on both backends; see `docs/spec-v0.1.md` §9b). On the Blood backend a generated `BsJson` runtime parses and serializes with the same canonical sorted-key output as the JavaScript backend:

```js
const data = JSON.parse(res.text);                  // -> Json (null when the text is not valid JSON)
const name = jsonText(jsonField(data, "name"));     // string field ("" if missing / not a string)
const tags = jsonField(data, "tags");               // nested Json value (array)
const first = jsonText(jsonAt(tags, 0));            // array element
const body = JSON.stringify({ text: "hello", n: 1 });   // BloodScript values -> JSON text
```

| Function | Result |
| --- | --- |
| `JSON.parse(text: string): Json` | parses JSON text; malformed input yields a null `Json` value (never throws) |
| `JSON.stringify(value): string` | serializes `number`, `float`, `string`, `boolean`, `null`, optionals, arrays/objects of those, and `Json` values (property names are emitted in sorted order; floats format like JavaScript; `None` → `null`) |
| `jsonText(v: Json): string` | string value; numbers/booleans as text; `""` for null/objects/arrays |
| `jsonNumber(v: Json): number` | number value truncated to an integer; `0` otherwise |
| `jsonBool(v: Json): boolean` | `true` only for JSON `true` |
| `jsonLength(v: Json): number` | array length or object key count; `0` otherwise |
| `jsonAt(v: Json, index: number): Json` | array element, or a null `Json` when out of range / not an array |
| `jsonField(v: Json, key: string): Json` | object member, or a null `Json` when missing / not an object |
| `jsonHas(v: Json, key: string): boolean` | whether an object has the key |
| `jsonKeys(v: Json): string[]` | object keys (`[]` otherwise) |
| `jsonIsNull(v: Json): boolean` | whether the value is `null` (or missing) |

`Json` is opaque: it can be stored, passed, put in arrays/objects and serialized, but not printed, interpolated, indexed or compared with `==`.

### 5. Timers

```js
function tick(): void { load(); }             // sync or async (Promise<void>) handler, no parameters
const id = setInterval(5000, tick);
clearInterval(id);
setTimeout(250, tick);
clearTimeout(id);
```

- `setTimeout(ms, handler): number`, `setInterval(ms, handler): number`, `clearTimeout(id): void`, `clearInterval(id): void`.
- `handler` is the name of a top-level function taking no parameters and returning `void` or `Promise<void>` (async handlers are wrapped so rejections are logged). Milliseconds first, handler name second.

### 6. Web storage

| Function | Effect |
| --- | --- |
| `localStorageGet(key): string` / `localStorageSet(key, value): void` / `localStorageRemove(key): void` | `window.localStorage` (persists across visits) |
| `sessionStorageGet(key): string` / `sessionStorageSet(key, value): void` / `sessionStorageRemove(key): void` | `window.sessionStorage` (per browser tab) |

Values and keys are strings. Storage access is wrapped in try/catch: when storage is unavailable or disabled, `get` returns `""` and `set`/`remove` are no-ops.

### 7. Event objects

`dom.on(id, event, handler)`, `element.on(event, handler)`, timers, router callbacks and SSE/WebSocket handlers use **named top-level functions** with one of these shapes:

- `function handler(): void` — no event needed (classic style);
- `function handler(event: Event): void` — receives a normalized event object;
- either of the above as `async function handler(...): Promise<void>` — rejections are logged.

```js
function onSubmit(event: Event): void {
    event.preventDefault();                  // stops the native form submit (no page reload)
    const text = dom.getValue("note-input");
    addNote(text);                           // async, fire-and-forget
}

dom.on("note-form", "submit", onSubmit);
```

`Event` fields (all always present on the normalized object; missing DOM values are `""` / `false` / `0`):

| Field | Type | Meaning |
| --- | --- | --- |
| `event.type` | `string` | event type (`"click"`, `"submit"`, `"keydown"`, `"message"`, `"open"`, ...) |
| `event.targetId` | `string` | `id` of `event.target` (`""` if none) |
| `event.value` | `string` | target's `value` for inputs/selects/textareas (else `""`) |
| `event.checked` | `boolean` | target's `checked` (checkboxes/radios) |
| `event.key` | `string` | `KeyboardEvent.key` (else `""`) |
| `event.data` | `string` | message data for SSE/WebSocket message events (else `""`) |
| `event.clientX`, `event.clientY` | `number` | mouse coordinates (integers; `0` for non-mouse events) |
| `event.button` | `number` | mouse button (`0` left, `1` middle, `2` right) |
| `event.shiftKey`, `event.ctrlKey`, `event.altKey`, `event.metaKey` | `boolean` | modifier keys |
| `event.preventDefault(): void` | method | cancels the default browser action (e.g. form submission, link navigation) |
| `event.stopPropagation(): void` | method | stops bubbling to ancestor listeners |

Event fields are read-only; use the DOM/Element APIs to change page state.

### 8. The `dom` API and Element handles

**Classic id-based helpers** — all take the element's `id`; a missing element throws a clear runtime error:

| Function | Effect |
| --- | --- |
| `dom.setText(id, text: string): void` | sets `textContent` |
| `dom.getText(id): string` | reads `textContent` |
| `dom.setHtml(id, html: string): void` | sets `innerHTML` (raw HTML — never pass untrusted text here) |
| `dom.setValue(id, value: string): void` / `dom.getValue(id): string` | input `value` |
| `dom.setChecked(id, value: boolean): void` / `dom.isChecked(id): boolean` | checkbox `checked` |
| `dom.addClass(id, cls)` / `dom.removeClass(id, cls)` / `dom.toggleClass(id, cls): boolean` / `dom.hasClass(id, cls): boolean` | class list |
| `dom.setStyle(id, prop, value): void` | `style.setProperty` |
| `dom.show(id): void` / `dom.hide(id): void` | clears / sets inline `display: none` |
| `dom.setAttr(id, name, value): void` / `dom.getAttr(id, name): string` | attributes (`""` if absent) |
| `dom.on(id, event, handler): void` | adds an event listener (handler shapes above) |

**Element handles** — an opaque `Element` value (DOM reference; stored/passed like any value, never printed or compared):

```js
const list = dom.find("#list");
dom.clear(list);
const li = dom.create("li");
li.id = "note-" + i;
li.text = "Buy milk";                 // textContent: safe for untrusted text
li.addClass("note");
li.on("click", onRowClick);
dom.append(list, li);
```

| Function | Result / effect |
| --- | --- |
| `dom.find(selector: string): Element` | first match of a CSS selector (a harmless null handle when nothing matches: reads return empty/zero values and methods do nothing) |
| `dom.findAll(selector: string): Element[]` | all matches as an array of handles |
| `dom.create(tag: string): Element` | creates a detached element (attach it with `dom.append` or `el.append`) |
| `dom.append(parent: Element, child: Element): void` | appends a child |
| `dom.remove(el: Element): void` | removes the element from the document |
| `dom.clear(el: Element): void` | removes all children |
| `dom.textOf(el): string` / `dom.text(el, text): void` | read / write `textContent` |
| `dom.htmlOf(el): string` / `dom.setHtmlOf(el, html): void` | read / write `innerHTML` (raw HTML — unsafe for untrusted text) |
| `dom.valueOf(el): string` / `dom.setValueOf(el, value): void` | input `value` |
| `dom.checkedOf(el): boolean` / `dom.setCheckedOf(el, checked): void` | checkbox `checked` |
| `dom.attrOf(el, name): string` / `dom.setAttrOf(el, name, value): void` | attributes |
| `dom.addClassOf(el, cls)` / `dom.removeClassOf(el, cls)` / `dom.toggleClassOf(el, cls): boolean` / `dom.hasClassOf(el, cls): boolean` | class list |
| `dom.showOf(el)` / `dom.hideOf(el)` | show / hide |

**Element properties** (assignable with `=`; reads return normalized values):

| Property | Type | Maps to |
| --- | --- | --- |
| `el.text` | `string` | `textContent` (escaped text: **safe** for user data) |
| `el.html` | `string` | `innerHTML` (**raw HTML**: only for trusted markup) |
| `el.value` | `string` | `value` |
| `el.checked` | `boolean` | `checked` |
| `el.id` | `string` | `id` |
| `el.hidden` | `boolean` | `hidden` attribute |

**Element methods:** `el.append(child: Element)`, `el.remove()`, `el.clear()`, `el.addClass(cls)`, `el.removeClass(cls)`, `el.toggleClass(cls): boolean`, `el.hasClass(cls): boolean`, `el.attr(name): string`, `el.setAttr(name, value)`, `el.show()`, `el.hide()`, `el.on(event, handler)`.

Example: building a list dynamically:

```js
function render(): void {
    const list = dom.find("#list");
    dom.clear(list);
    let i = 0;
    while (i < notes.length) {
        const li = dom.create("li");
        li.id = `note-${i}`;
        li.text = notes[i];               // textContent, not HTML
        dom.append(list, li);
        i++;
    }
    dom.find("#empty").hidden = notes.length > 0;
}
```

Type errors are reported like everywhere else, e.g. `dom.setText("x", 5)` → `argument 2 of 'dom.setText' must be string, got number`; `dom.append(el, "x")` → `argument 2 of 'dom.append' must be Element, got string`; assigning to an unknown/read-only property or using a compound assignment on an element property is rejected.

### 9. SPA routing helpers

Hash routing (works on any static host):

```js
function onRoute(event: Event): void {
    const page = hashGet();               // location.hash without "#"
    if (page == "about") { showAbout(); } else { showHome(); }
}
onHashChange(onRoute);                    // called on every hashchange (also receives the Event)
hashSet("about");                         // sets location.hash -> triggers onHashChange
```

History routing:

```js
pushPath("/settings");                    // history.pushState (updates location.pathname + search without reload)
replacePath("/settings");                 // history.replaceState
const current = pathGet();                // location.pathname + location.search
onPopState(onClosed);                     // called on popstate (Back/Forward, popstate Event)
```

With history routing the server must serve your `index.html` for every route (SPA fallback); hash routing needs no server support.

### 10. SSE and WebSocket clients

```js
let sseId = 0;
function onSse(e: Event): void {
    if (e.type == "message") { dom.setText("feed", e.data); }
}
sseId = sseOpen("/events", onSse);        // EventSource; returns a connection id
sseClose(sseId);

let ws = 0;
function onWs(e: Event): void {
    if (e.type == "open") { wsSend(ws, "ping"); }
    else if (e.type == "message") { dom.setText("ws", e.data); }
    else if (e.type == "close") { dom.setText("ws", "closed"); }
}
ws = wsOpen("/ws", onWs);                 // WebSocket; a relative URL resolves against the page's host (ws:// or wss://)
wsSend(ws, "hello");                      // sends now, or queues until the socket opens
wsClose(ws);
```

- `sseOpen(url: string, handler): number`, `sseClose(id: number): void`: handler shapes are `(): void`, `(event: Event): void`, or async `Promise<void>`. Message events carry `event.type = "message"` and `event.data`; error/reconnect events call the handler with `event.type = "error"`.
- `wsOpen(url: string, handler): number`, `wsSend(id: number, text: string): void`, `wsClose(id: number): void`: the handler is called for `open`, `message` (`event.data`), `close` and `error` events.

### 11. Modules: `import` and shared code

```js
// lib/format.bloodscript
const appTitle = "Notes";
function plural(count: number, word: string): string { return count == 1 ? `${count} ${word}` : `${count} ${word}s`; }

// app.bloodscript
import { appTitle, plural as countLabel } from "./lib/format.bloodscript";
console.log(countLabel(2, "note"), appTitle);
```

- Syntax: top-level `import { name, other as alias } from "./relative/path.bloodscript";` (or `.bs`). Paths must end in `.bloodscript`/`.bs` and resolve to a file inside the project root.
- **Exports:** every top-level `function` and every top-level `const` of a module is exported under its original name. Mutable top-level `let` variables stay private. Imported `const`s are read-only bindings; imported functions have their checked signatures (wrong argument types/counts are compile errors in the importer).
- **Execution:** importing a module evaluates it once (its top-level statements run, like native ES modules); the importer's own top-level code runs afterwards. Import cycles, duplicate names, conflicting local declarations and imports inside functions are compile errors.
- **Output:** each module becomes its own ES module next to the entry (`lib/format.js`) with native `import`/`export`; `bloodscript dev` compiles modules on request, `bloodscript web build` writes them into `dist/`, and `bloodscript build --target js` writes them beside the output file. Errors inside a module are reported at the import line with the module's own `file:line:col`.
- Modules in web projects are emitted as native ES modules (web mode / JavaScript backend); `bloodscript dev`, `bloodscript web build` and `build --target js` resolve them. On native Blood targets (`bloodscript run/build/check/serve`, strict + server) relative imports are bundled into one program instead (dependency names get a `__modN_` prefix; see `docs/spec-v0.1.md` §9d). The WASM web backend does not support imports yet (diagnostic naming `--backend js`).

## Full SPA example (`examples/web/notes`)

[`examples/web/notes`](../examples/web/notes) is the Phase 12 demonstration: `app.bloodscript` + shared module `lib/format.bloodscript` + `index.html` + `style.css`.

It uses:

- `import { appTitle, maxNoteLength, statusText } from "./lib/format.bloodscript"`;
- `async function loadNotes(): Promise<void>` with `await fetch("/api/notes")` + `JSON.parse` + `jsonAt/jsonText` to fill the list;
- `async function addNote(raw: string): Promise<void>` doing `await fetch("/api/notes", "POST", "application/json", JSON.stringify({ text }))`;
- `onFormSubmit(event: Event)` calling `event.preventDefault()` and firing `addNote(text)` without a page reload;
- `onDraft(event: Event)` using `event.value`, `onKey(event)` using `event.key`, `onListClick(event)` using `event.targetId`, `event.clientX`, `event.clientY`;
- element handles (`dom.find`, `dom.create`, `dom.clear`, `dom.append`, `li.text`, `li.id`, `li.setAttr`, `li.on`) to render the list safely;
- `localStorageGet/Set/Remove` for the draft, `localStorageRemove` after a successful add;
- `setInterval(5000, refreshTick)`, `clearInterval`, `setInterval` again for pause/resume auto-refresh;
- a shared module (`lib/format.bloodscript`) exporting `const`s and functions.

The page fetches `/api/*` from its own origin. To run it by hand, serve the built SPA and the `examples/server/notes` API behind the same origin (for example a Caddy/nginx route for `/api/*`, or the ~30-line Node proxy used in the browser test — see `tests/browser.test.ts`). The real-browser test builds the BloodScript notes server, proxies `/api/*` to it, and verifies every interaction in Chromium.

## Counter example (`examples/web/counter/app.bloodscript`)

Still supported on both backends (JS and WASM):

```js
let count = 0;
let step = 1;

function render(): void {
    dom.setText("count", `${count}`);
    if (count > 0) {
        dom.addClass("count", "positive");
        dom.removeClass("count", "negative");
    } else {
        dom.removeClass("count", "positive");
        dom.removeClass("count", "negative");
    }
    dom.setText("hint", count == 0 ? "At zero — use + and − to start counting." : `Counting by ${step}: now at ${count}.`);
}

function increment(): void { count += step; render(); }
function decrement(): void { count -= step; render(); }

dom.on("inc", "click", increment);
dom.on("dec", "click", decrement);
render();
```

## What the generated page looks like

The dev server serves `index.html` with two extra lines before `</body>`:

```html
<script type="module" src="/app.js"></script>
<script>(() => { try { const es = new EventSource("/__bloodscript/events"); es.onmessage = () => location.reload(); } catch (e) {} })();</script>
```

`web build` injects only the first line. `app.js` is standard ES2022 with no dependencies: browser runtime helpers (`__bs_el`, `__bs_ev`, `__bs_fetch`, `__bs_json_parse`, handle/event/timer/storage/router/SSE/WebSocket helpers), `import` statements for imported modules, module globals, your functions (`async function` when async), `__bs_main()` (called on load), and named exports for every function and `const`.

## Limits (web layer v1, Phase 12; language features Phase 13)

- **Phase 12 browser-only APIs (`async`/`await`, `Promise<T>`, `fetch`, timers, storage, routing, SSE/WebSocket, `Event` objects, `Element` handles) are implemented on the JavaScript web backend only.** The WASM web backend (`--backend wasm`) keeps the classic `dom.*` feature set and rejects the rest (plus all Phase 13 additions below) with clear compile errors naming `--backend js`. `JSON`/`Json` and the Phase 13 language features (arrows/closures, `switch`, `do...while`, `try/catch/throw`, optionals, `Map`/`Set`, new stdlib methods, modules via bundling, new Math/time helpers) are **not** web-only: they work in strict and server Blood builds too.
- **Closures and callbacks:** on the JavaScript backend arrows are real closures and can be stored in function-typed variables/parameters; on the Blood backend only inline arrows passed directly to array methods (`map/filter/forEach/reduce/some/every/find/findIndex/sort`) are supported (compiled to inline loops), and stored function values are rejected by codegen with a hint naming `--backend js`. Nested `function` declarations are not supported anywhere (use arrows for function values).
- **Errors:** `try/catch/throw` works in all modes (caught values are strings; `throw` takes a string). `fetch` rejections still surface through `async` promise chains (logged by `__bs_bg` when a statement-level async call is fired and forgotten); `JSON.parse` never throws. Server handlers that throw without catching produce a `500` fault.
- **JSON limits:** `Json` values are read through the `json*` accessors; there is no iteration protocol over `Json` objects. `JSON.stringify` requires serializable BloodScript values (no `Promise`/`Element`/`Map`/`Set`/function values). Keys are sorted on output; `\u` surrogate pairs are not combined on Blood, and extreme float magnitudes may format differently than JavaScript.
- **String index differences:** string methods that take or return offsets (`slice`, `charAt`, `indexOf`, `padStart`/`padEnd`, `repeat` lengths) count UTF-8 bytes on Blood and UTF-16 code units on JavaScript (identical for ASCII). `toUpperCase`/`toLowerCase` map ASCII letters on Blood.
- `fetch` responses are fully read as **text** before resolving (`{ ok, status, text }`); there is no request-header control beyond `Content-Type`, no streaming, no `FormData` uploads from BloodScript yet (uploads exist on the server side; the browser would need `fetch(url, "POST", "multipart/form-data; boundary=...", body)` with a hand-built body or plain `Content-Type`).
- Element handles can address only what CSS selectors match (`dom.find`/`dom.findAll`) or elements you create; there is no `window`/`document` object, no `dataset`, `style` object or `textContent`-style property beyond the listed set, and no `querySelector` on an `Element` handle (use `dom.find`). Missing elements from `dom.find` return a null handle (silent no-ops), while classic id-based `dom.*` throws — pick the style that fits.
- Event objects are a normalized snapshot (listed fields only; no `keyCode`, `touches`, `relatedTarget`, etc.), and `dom.on` registers on elements that exist when it runs (use `el.on` for created elements).
- Routing has no route matcher/guards — use `hashGet()`/`pathGet()` and your own `if`/`else`. History routing needs a server SPA fallback.
- SSE/WebSocket: one global handler per connection; no binary WebSocket frames, no subprotocols/headers, no reconnect logic beyond the browser's own `EventSource` retry; SSE errors call the handler with `type = "error"` (and EventSource reconnects automatically).
- Modules: native Blood builds bundle relative imports (no circular imports, no re-exports, no npm packages); web projects emit native ES modules (no circular or dynamic imports, no default exports, no re-exports, no npm packages), and `bloodscript emit --target js` (single-file print) does not resolve imports - use `dev`, `web build` or `build --target js`.
- Strict/Blood script mode (`run`, native executables, plain `--target wasm32-unknown`) does not compile `dom.*`, web globals or the Phase 12 browser APIs (it reports a hint to use the web commands), but does support `JSON`, arrows, `switch`, `do...while`, `try/catch`, optionals, `Map`/`Set` and the Phase 13 stdlib. Blood-compiled WASM exports remain available for computation modules called from JS (see `docs/js-interop.md`).
- Live reload is a full page reload (no hot module replacement). It is best-effort: file watching uses `fs.watch`, and compile-on-request works even if watching is unavailable.
- If the default port cannot be bound on your machine (Windows sometimes reserves port ranges), pass `--port <n>` (for example `--port 8080`).
