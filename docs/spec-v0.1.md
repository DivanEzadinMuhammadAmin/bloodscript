# BloodScript Language Specification — v0.1

BloodScript is a small, statically typed, JavaScript-inspired scripting language. A `.bs` file is compiled to Blood source and then built or run by the Blood toolchain, so every program runs natively (and can target WebAssembly where Blood supports it).

Status: **v0.1 — Phase 13 (language completeness + stdlib breadth)**. Files: `*.bs` (UTF-8).

## 1. Lexical structure

- Whitespace separates tokens; newlines are insignificant.
- Comments: `// line` and `/* block */` (block comments do not nest).
- Identifiers: `[A-Za-z_$][A-Za-z0-9_$]*`.
- Keywords (reserved): `let const function return if else while for of switch case default do break continue try catch throw true false null`. `null` is a literal of the optional types (see §2).
- Numbers: integer `42` (type `number`) or float `3.14` (type `float`). No exponents, hex, or numeric separators in v0.1.
- Strings: `"..."` or `'...'` with escapes `\n \r \t \\ \" \' \$`. Type `string`.
- Template literals: `` `text ${expr} more` `` — interpolates expressions, type `string`.
- Punctuation: `( ) { } [ ] ; , . : ? =>`
- Operators: `+ - * / % = == != < <= > >= && || ?? ! ++ -- += -= *= /= %=`

Semicolons are optional; one statement per line is the intended style.

## 2. Types

| Source type | Meaning | Blood type |
| --- | --- | --- |
| `number` | 64-bit signed integer | `i64` |
| `float` | 64-bit IEEE float | `f64` |
| `string` | UTF-8 text | `str` |
| `boolean` | `true` / `false` | `bool` |
| `void` | no value (function results only) | unit |
| `T[]` | growable array of `T` | `Vec<T>` |
| `{ name: string, age: number }` | structural object | generated Blood `struct` |
| `bytes` | raw byte buffer (server mode only; no literals, cannot be printed/interpolated/compared) | `Vec<u8>` |
| `T?` | optional value: `T` or `null` (no nested `T??`; write `T?[]` for an array of optionals, `T[]?` for an optional array) | `Option<T>` |
| `Map<string, V>` | string-keyed map | `Map<str, V>` |
| `Set<string>` | set of strings | `Set<str>` |
| `(a: number, b: number) => R` | function type (stored values/parameters; not supported by the Blood backend yet) | — |
| `Promise<T>` | async result (web mode, JavaScript backend; opaque except `await`, passing/storing) | — (JS backend only) |
| `Event` | normalized DOM event passed to handlers (web mode, JavaScript backend) | — (JS backend only) |
| `Element` | DOM element handle (web mode, JavaScript backend) | — (JS backend only) |
| `Json` | parsed JSON value (all modes; access via `json*` helpers) | runtime `BsJson` |

There is no implicit conversion between `number` and `float` (use a literal of the right type), and no `any`. `Promise<T>`, `Event`, `Element` and `async`/`await` are web-mode-only (Phase 12, JavaScript web backend). Type suffixes apply left to right: `number?[]` is an array of optional numbers, `number[]?` is an optional array of numbers.

Optional types, `Map<string, V>`, `Set<string>`, function types, `switch`, `do...while`, `try/catch/throw`, inline arrows and the Phase 13 standard library are available in strict, web and server modes. **On the Blood backend** (strict + server + WASM web) stored function values (assigning arrows to variables, function-typed parameters/returns, returning closures) are rejected with a compile error naming `--backend js`; inline arrows passed directly to array methods are compiled inline. The JavaScript backend supports stored closures with normal lexical capture.

## 3. Declarations and scope

```js
let count = 0;              // mutable local; type inferred from initializer
const limit: number = 10;   // immutable; annotation optional when initialized
let name: string;           // no initializer requires an annotation
```

- `let x;` without initializer or annotation is an error. Defaults for `let x: T;`: `0`, `0.0`, `""`, `false`, empty array, empty map/set, `.None` for optionals, `Json` null. Objects need an initializer.
- `const` requires an initializer and cannot be reassigned.
- `let`/`const` are block scoped; shadowing in an inner block is allowed; redeclaring in the same block is an error.
- `let x: number? = null;` is valid; a bare `let x = null;` is an error (annotate the optional type).

## 4. Functions

```js
function add(a: number, b: number): number {
    return a + b;
}

function greet(name: string): void {
    console.log("Hello, " + name + "!");
}
```

- Parameter types are required. The return type is required for non-void functions; omit it (or write `: void`) when nothing is returned.
- Every path of a non-void function must `return` a value.
- Functions are declared at top level only, may call each other before their declaration, and may recurse. `main` and `console` are reserved names.
- Parameters are read-only (assigning to a parameter or mutating an array/object parameter is an error).
- **Arrows / lambdas:** `(x: number) => x * 2` (expression body) or `(x: number) => { ...; return ...; }` (block body), `() => ...`, `x => ...` for one untyped parameter. Parameter types may be omitted when context supplies them (array-method callbacks, function-typed parameters). Arrow bodies can read and assign enclosing locals (closures).
- **Inline callbacks + array methods:** arrows passed directly to `.map/.filter/.forEach/.reduce/.some/.every/.find/.findIndex/.sort` are compiled to inline loops on the Blood backend (expression bodies, and block bodies whose `return` is not inside a nested loop/switch; `forEach` callbacks must return `void`). On the Blood backend a `return` inside a loop or switch inside a callback is rejected with a clear error; restructure it or use `--backend js`.
- **Stored functions:** a function type `(x: T) => R` may annotate a local variable, parameter or return type. On the JavaScript backend arrows are first-class closures; on the Blood backend stored function values are rejected by codegen with a hint naming `--backend js`. Top-level `function` names are still not expression values anywhere (`function 'f' cannot be used as a value`).

## 5. Expressions and operators

From highest to lowest precedence:

1. Primary: literals (`42`, `3.5`, `"s"`, `true`/`false`, `null`), identifiers, `( expr )`, array literal `[a, b]`, object literal `{ a: 1, b: "x" }`, arrow `(a, b) => ...`, `name(args)`, `obj.prop`, `arr[i]`
2. Postfix `++` `--` (statement position)
3. Unary `-` `!` `+` and prefix `++` `--`
4. `* / %`
5. `+ -`
6. `< <= > >=`
7. `== !=`
8. `&&`
9. `||`
10. `??`
11. `? :` (right-associative)
12. `=` `+=` `-=` `*=` `/=` `%=` (right-associative)

Typing rules:
- `+` works on `number+number`, `float+float`, `string+string` (concatenation). `- * / %` need matching numeric types. `string + printable` also concatenates (number/float/string/boolean), formatting floats like JavaScript.
- `< <= > >=` compare two numbers, two floats, or two strings → `boolean`.
- `== !=` compare two values of the same type (`number`, `float`, `string`, `boolean`) → `boolean`; an optional may only be compared with `null` (`x == null`, `x != null`). Arrays, objects, maps and sets cannot be compared in v0.1.
- `??` takes an optional `T?` on the left and a `T` (or another `T?`, yielding `T?`) on the right; it evaluates the right side only when the left is `null`.
- **Optional types and narrowing:** a non-optional `T` is assignable to `T?` anywhere a value is produced (initializers, assignments, arguments, returns, `push`/`unshift`, array literals, ternary branches, map values), and `null` is assignable to `T?`. `x` of type `T?` must be unwrapped with `x ?? fallback` before using it as `T` (arithmetic, printing, passing as `T`). `if (x != null) { ... }` treats `x` as `T` inside the then-branch; `if (x == null) { ... } else { ... }` treats `x` as `T` in the else-branch. The narrowed variable is read-only inside that branch (assigning to it, or to fields/elements of it, is a compile error).
- `&& || !` require `boolean` (conditions are never coerced from other types).
- `i++` / `++i` add 1; `i--` / `--i` subtract 1. They are statements only.
- Compound assignment: `+=` works on numbers, floats, and strings; `-= *= /= %=` on numbers and floats.
- Reading a variable copies value semantics: strings, arrays, objects, maps and sets are copied on assignment and argument passing.

Built-ins:
- `console.log(a, b, ...)` prints its arguments separated by spaces and a newline. Arguments must be `number`, `float`, `string`, or `boolean`. Floats print like JavaScript (`2.0` prints `2`). `console.log()` prints an empty line.
- `array.length`, `string.length`, `map.size`, `set.size` → `number`.
- `array.push(x)` — appends `x` (element type must match); the array must be a mutable local.
- `array[i]` reads/writes an element; the index must be `number`.
- `object.field` reads/writes an object field.

## 6. Statements

```js
if (cond) { ... } else if (cond) { ... } else { ... }
while (cond) { ... }
do { ... } while (cond);
for (let i = 0; i < n; i++) { ... }
for (const item of items) { ... }
switch (value) { case 1: ...; break; default: ... }
try { ... } catch (e) { ... }
throw "message";
break; continue;
```

- Conditions must be `boolean`.
- `if`, `while`, and `for` bodies may be a block or a single statement.
- `for (init; test; update)` accepts one `let`/`const` declaration (or an assignment/update/empty) as init, an optional boolean test, and an optional update expression. `continue` runs the update before re-testing, as in JavaScript.
- `for (const x of arr)` iterates an array; `x` is a read-only binding (allowed: `const` or `let`).
- `switch` (no fallthrough): exactly the first matching `case` body runs; `break` is optional and exits the switch. `default` is optional and may be written anywhere in the switch. The discriminant and case values must all be `number`, `float`, `string` or `boolean`. Duplicate `default` is an error.
- `break` applies to the nearest enclosing loop or `switch`. `continue` applies to loops; `continue` that would cross a `switch` to reach an outer loop is rejected in v0.1.
- `do { body } while (cond);` always runs the body once, then checks a boolean condition.
- **Errors:** `throw expr` takes a `string` message (errors are strings; there is no error class). `try { ... } catch (e) { ... }` or `try { ... } catch { ... }` catches thrown strings; `e` is typed `string`. Errors propagate across function calls. On the Blood backend an uncaught error exiting `main` is a runtime failure; in web/JS mode it is a JS `Error` with the message; in server mode an uncaught error in a handler becomes a request fault (`500`). A `try` whose body cannot throw is compiled as its body alone (no dead handler).
- Top-level statements (outside functions) run in order as the program entry. Top-level `let`/`const` are visible only to later top-level statements, not inside functions (server/web mode: module globals).

## 7. Objects

Object literals create values of a structural object type. Two object types are the same when they have the same field names and field types; fields may be written in any order.

```js
let user = { name: "Ada", age: 36 };
user.age = user.age + 1;
console.log(user.name);        // Ada
```

- An object type can be written explicitly: `{ name: string, age: number }`.
- Objects (and arrays) cannot be printed by `console.log` or compared with `==` in v0.1.
- An object variable needs an initializer if it has no type annotation.

## 8. Loops, effects, and the Blood backend

- Functions that call `console.log` (directly or through other functions, including inside array callbacks) receive the Blood effects `needs { std.sys.Stdio } fails { std.sys.IoError }` automatically; nothing is needed in BloodScript source. Calls to such functions append `?`.
- Functions that may raise a BloodScript error (`throw` outside a `try`, or calling a function that can) receive `fails { BsThrow }` with a small `BsThrow { msg: str }` error struct; calls append `?`; `try/catch` lowers to Blood `try { ... } catch { BsThrow { msg } => ... }`. A `try` whose body cannot throw is emitted as its body (Blood rejects unreachable catches).
- `Math.random()` and `nowMs()`/`dateText`-based timing add `needs { std.sys.Random }` / `needs { std.sys.Clock }` transitively to functions and `main`.
- Optional types lower to `Option<T>` (`.Some(v)`/`.None`, `??`, `.is_some()`/`.is_none()`, `if x is .Some(v)` narrowing); maps/sets lower to `Map<str, V>`/`Set<str>`; `Json` uses a generated `BsJson` enum with a recursive parser/serializer; array callbacks are compiled to inline loops (no closures).
- Generated Blood uses: `i64`, `f64`, `str`, `bool`, `Vec<T>`, `Option<T>`, `Map`, `Set`, `priv struct`, `enum`, `priv fn`, `let`, `if`, `while`, `for ... in`, `break`, `continue`, `return`, `try/catch`, `fail`, `std.text.*`, string interpolation `${...}`, `std.sys.Stdio.write_out(...)?`, and the generated `bs_*`/`bsw_*` runtime helpers.
- Stored function values are not representable on the Blood backend yet: codegen rejects them with a compile error naming `--backend js`.

## 9. Web mode (JavaScript backend)

Programs compiled for the web (`bloodscript dev`, `bloodscript web build`, `bloodscript build --target js`) are checked in **web mode**:

- Top-level `let`/`const` declarations are module globals: functions may read and assign them. They are initialized in source order when the page loads.
- **Syntax additions (web mode):** `async function name(...): Promise<T>` (the `: Promise<T>` return type is required; `Promise<T>` requires `async`), `await expr` (inside async functions only; operand must be `Promise<T>`), `import { name, other as alias } from "./path.bloodscript";` at top level, and the types `Promise<T>`, `Event`, `Element`. (`Json`, `JSON.parse`/`JSON.stringify`, arrows/callbacks, `switch`, `do...while`, `try/catch/throw`, optional types, `Map`/`Set` and the Phase 13 standard library work in every mode — see §2–§6, §9b and §9d.) Unexpected `await`/`async`/`import` outside their supported modes are compile errors with a hint.
- **Async:** calling an async function yields `Promise<T>`; `return` in an async function expects `T` (or the promise); `Promise<void>` needs no return. An async call used as an expression statement is fire-and-forget (rejections are logged with `console.error`).
- **Browser built-ins (web mode, JavaScript backend):**
  - `fetch(url: string): Promise<{ ok: boolean, status: number, text: string }>` and `fetch(url, method: string, contentType: string, body: string)` (same result; body read as text).
  - `setTimeout(ms: number, handler): number`, `setInterval(ms: number, handler): number`, `clearTimeout(id)`, `clearInterval(id)` — `handler` is a top-level function name taking no parameters and returning `void` or `Promise<void>`.
  - `localStorageGet(key): string`, `localStorageSet(key, value)`, `localStorageRemove(key)`, `sessionStorageGet/Set/Remove` (string values; unavailable storage reads `""` / is a no-op).
  - `JSON.parse(text: string): Json` (malformed text → null value, never throws), `JSON.stringify(value): string` and the `Json` accessors `jsonText`, `jsonNumber`, `jsonBool`, `jsonLength`, `jsonAt`, `jsonField`, `jsonHas`, `jsonKeys`, `jsonIsNull` — these are available in **all modes** now (see §9b).
  - Routing: `hashGet(): string`, `hashSet(value: string)`, `pathGet(): string`, `pushPath(path: string)`, `replacePath(path: string)`, `onHashChange(handler)`, `onPopState(handler)`.
  - SSE/WebSocket: `sseOpen(url: string, handler): number`, `sseClose(id)`, `wsOpen(url: string, handler): number` (relative URLs resolve to `ws://`/`wss://` + host), `wsSend(id, text: string)`, `wsClose(id)`.
- **DOM (id-based):** `dom.setText(id, text)`, `dom.getText(id)`, `dom.setHtml(id, html)`, `dom.setValue(id, value)`, `dom.getValue(id)`, `dom.setChecked(id, value)`, `dom.isChecked(id)`, `dom.addClass(id, cls)`, `dom.removeClass(id, cls)`, `dom.toggleClass(id, cls): boolean`, `dom.hasClass(id, cls): boolean`, `dom.setStyle(id, prop, value)`, `dom.show(id)`, `dom.hide(id)`, `dom.setAttr(id, name, value)`, `dom.getAttr(id, name): string`, `dom.on(id, event, handler)`.
- **Element handles (`Element`):** `dom.find(selector): Element` (null handle when no match), `dom.findAll(selector): Element[]`, `dom.create(tag): Element`, `dom.append(parent, child)`, `dom.remove(el)`, `dom.clear(el)`, `dom.textOf(el)`, `dom.text(el, text)`, `dom.htmlOf(el)`, `dom.setHtmlOf(el, html)`, `dom.valueOf(el)`, `dom.setValueOf(el, value)`, `dom.checkedOf(el)`, `dom.setCheckedOf(el, checked)`, `dom.attrOf(el, name)`, `dom.setAttrOf(el, name, value)`, `dom.addClassOf(el, cls)`, `dom.removeClassOf(el, cls)`, `dom.toggleClassOf(el, cls): boolean`, `dom.hasClassOf(el, cls): boolean`, `dom.showOf(el)`, `dom.hideOf(el)`. Readable/assignable properties: `el.text` (textContent), `el.html` (innerHTML, raw), `el.value`, `el.checked`, `el.id`, `el.hidden`; only `=` assignment is allowed on them. Methods: `el.append(child)`, `el.remove()`, `el.clear()`, `el.addClass(cls)`, `el.removeClass(cls)`, `el.toggleClass(cls): boolean`, `el.hasClass(cls): boolean`, `el.attr(name): string`, `el.setAttr(name, value)`, `el.show()`, `el.hide()`, `el.on(event, handler)`.
- **Event objects (`Event`):** an event handler is a top-level function taking no parameters or one `event: Event` parameter, returning `void` or `Promise<void>` (async handlers are wrapped so rejections are logged). Event fields (read-only): `type`, `key`, `targetId`, `value`, `data` (`string`); `checked`, `shiftKey`, `ctrlKey`, `altKey`, `metaKey` (`boolean`); `clientX`, `clientY`, `button` (`number`). Methods: `event.preventDefault()`, `event.stopPropagation()`. Fields are normalized snapshots: missing DOM data reads as `""`/`false`/`0`.
- **Modules:** `import { name, other as alias } from "./relative/file.bloodscript"` (or `.bs`) at top level; specifier must end with `.bloodscript`/`.bs` and stay inside the project root. Every top-level function and top-level `const` of a module is exported (mutable top-level `let` stays private); imported names are type-checked against the exporting module. Each module is emitted as a native ES module (entry at `app.js`; imported modules at their project-relative `.js` path), evaluated once on first import. Cycles, missing exports, duplicate/conflicting names and nested imports are compile errors. `bloodscript dev`, `bloodscript web build` and `bloodscript build --target js` all support multi-module projects; `.bloodscript`/`.bs` sources are never served or shipped.
- String arguments are `string`, boolean arguments are `boolean`, element arguments are `Element`; everything else is checked as usual. `bytes` and server built-ins are rejected in web mode.

In strict mode (`bloodscript run`, native builds, WebAssembly targets) `dom`, `fetch`, `setTimeout`/`setInterval`, storage, routing, SSE/WebSocket, `Event`, `Element`, `Promise`, `async`/`await` and top-level variables inside functions are not available; `JSON`/`Json`, arrows (inline callbacks), `switch`, `do...while`, `try/catch/throw`, optionals, `Map`/`Set`, the Phase 13 standard library and file-based `import`s are available (imports are bundled — see §9d). See [web.md](web.md).

Web-mode programs can be built with two backends: the JavaScript backend (`--backend js`, default) or the WASM web backend (`--backend wasm`), which compiles the same program through Blood to WebAssembly. The WASM web backend additionally requires: mutable top-level globals must be `number`/`float`/`boolean`; `const` top-level globals must be constant expressions (no calls); string getters are limited to 4096 bytes; and it rejects the Phase 12 features (async/await, `Promise`, `fetch`, timers, storage, routing, SSE/WebSocket, `JSON`, `Event`/`Element`, `Event`-parameter or async handlers, element handles, imports) and the Phase 13 additions (arrows/callbacks, `switch`, `do...while`, `try/catch/throw`, optionals/`null`/`??`, `Map`/`Set`, the new array/string/Math/time helpers) with compile errors that point at `--backend js`. These restrictions are reported as compile errors in that mode only.

## 9b. Standard library (v0.1)

All modes provide the same built-ins (float formatting matches JavaScript on both backends):

- **Math:** `Math.abs(x)` (`number` → `number`, `float` → `float`), `Math.min(a, b)`, `Math.max(a, b)` (two numbers or two floats), `Math.pow(x, y)` (two floats → `float`), `Math.sqrt(x)`, `Math.floor(x)`, `Math.ceil(x)`, `Math.round(x)`, `Math.sin(x)`, `Math.cos(x)`, `Math.tan(x)`, `Math.trunc(x)` (`float` → `float`), `Math.random()` (`float` in `[0, 1)`; on Blood uses the `std.sys.Random` capability).
- **Time:** `nowMs(): number` (milliseconds since the Unix epoch, UTC; Blood `std.sys.Clock` capability) and `dateText(ms: number): string` (UTC `"YYYY-MM-DD HH:MM:SS"`).
- **Strings:** `s.length`; `s.trim()`, `s.trimStart()`, `s.trimEnd()`; `s.startsWith(p)`, `s.endsWith(p)`, `s.contains(p)`, `s.indexOf(p)` (`number`, `-1` when absent), `s.replace(from, to)` (all occurrences), `s.split(sep)` (`string[]`); `s.slice(start[, end])` (negative indices count from the end), `s.charAt(i)` (`""` out of range), `s.repeat(n)` (`n <= 0` → `""`), `s.padStart(len, pad)`, `s.padEnd(len, pad)`; `s.toUpperCase()`, `s.toLowerCase()` (ASCII case mapping on Blood).
- **Arrays** (mutating methods need a mutable local receiver): `.push(x)`; `.pop(): T?`, `.shift(): T?` (null when empty), `.unshift(x)`; `.slice(start[, end]): T[]`, `.concat(other: T[]): T[]`, `.reverse()` (in place, `void`); `.indexOf(x): number`, `.includes(x): boolean` (arrays of `number`, `float`, `string`, `boolean`); `.join(sep)` for arrays of `number`, `float`, `string`, `boolean`; `.sort()` (ascending natural order for primitive arrays, in place, `void`) and `.sort((a, b) => number)` (comparator: negative when `a` before `b`; stable); `.length`, `arr[i]`.
- **Array callbacks (inline arrows):** `.map((x) => ...)` → array of results; `.filter((x) => boolean)`; `.forEach((x) => void)`; `.reduce((acc, x) => acc, init)` (result type is the initial value's type); `.some/.every((x) => boolean)` (short-circuit); `.find((x) => boolean): T?`, `.findIndex((x) => boolean): number` (`-1` when not found). On Blood these compile to inline loops; callbacks must be inline arrows (no stored function values).
- **Map:** `let m: Map<string, V> = mapNew();` — `.get(key): V?`, `.set(key, value): void`, `.has(key): boolean`, `.delete(key): boolean`, `.clear(): void`, `.keys(): string[]` (sorted ascending), `.values(): V[]` (ordered by sorted key), `.size`. Keys are restricted to `string`; values may be any non-void type and follow value semantics. `.keys()/.values()` have the same sorted order on both backends.
- **Set:** `let s: Set<string> = setNew();` — `.add(value): void`, `.has(value): boolean`, `.delete(value): boolean`, `.clear(): void`, `.values(): string[]` (sorted ascending), `.size`.
- **JSON (all modes; also available in server and strict Blood programs):** `JSON.parse(text: string): Json` (malformed text → null `Json`, never throws), `JSON.stringify(value): string` (number, float, string, boolean, `null`, optionals, arrays, objects and `Json`; object field names sorted alphabetically; floats formatted like JavaScript; `None` → `null`), and `Json` accessors `jsonText(v): string`, `jsonNumber(v): number`, `jsonBool(v): boolean`, `jsonLength(v): number`, `jsonAt(v, index): Json`, `jsonField(v, key): Json`, `jsonHas(v, key): boolean`, `jsonKeys(v): string[]` (sorted), `jsonIsNull(v): boolean`. `JSON.stringify(JSON.parse(text))` produces canonical sorted-key output on both backends.
- `parseInt(s)` (`number`) and `parseFloat(s)` (`float`): the whole trimmed string must be a valid base-10 integer / decimal float; otherwise they return `0`. `parseFloat` accepts exponent notation.
- `jsonString(s)` (`string`): the JSON-escaped string literal for `s`, including quotes (`jsonString("a\"b")` → `"a\"b"`); identical output on the Blood and JavaScript backends.

`indexOf`, `slice`, `charAt`, `padStart`/`padEnd` and `repeat` count bytes on the Blood/WASM backends and UTF-16 code units on the JavaScript backend (identical for ASCII; `charAt` on Blood returns the whole UTF-8 scalar at a byte offset). `JSON.stringify` floats follow JavaScript number formatting for ordinary values (integer-valued floats print without `.0`); extreme-sized floats may format differently.

## 9c. Server mode (Blood native backend)

Programs compiled with server mode (`bloodscript build file.bloodscript --target server`, `bloodscript serve file.bloodscript`) become native HTTP server executables (compiled by Blood). Server mode adds:

- **Shared state:** top-level `let`/`const` declarations are globals shared by all requests (any type: number, float, boolean, string, arrays, objects, `bytes`). A top-level initializer may not reference another top-level variable or call stateful server built-ins (`dbExec`, `dbQuery`, `dbScript`, `session.*`, `csrf*`).
- **Top-level declarations (compile-time):** `route(method, pattern, handler)` (method string literal: `GET`/`POST`/`PUT`/`PATCH`/`DELETE`/`HEAD`/`OPTIONS`/`*`; pattern like `/hello/{name}`; handler is a top-level `function handler(): void`; `GET` routes also serve `HEAD`), `static(prefix, dir)` (both string literals; serves `GET`/`HEAD`, files read as bytes with MIME by extension), `listen(port)` (default 8080; `PORT` overrides), `dbOpen(path)` (once, enables the SQLite built-ins). Any other top-level statement runs once at startup, before accepting connections.
- **Database (SQLite via Blood's `sql` + `sql.sqlite` packages, added to the generated manifest automatically):**
  - `dbScript(sql: string): boolean` — multi-statement script (schema, or a `BEGIN ...; ...; COMMIT;` transaction); `false` if any statement failed.
  - `dbExec(sql: string, params: string[]): number` — one statement with bound `?` parameters; rows changed, or `-1` on error.
  - `dbQuery(sql: string, params: string[], rowShape: object literal): Row[]` — `SELECT` returning objects shaped like `{ id: 0, name: "" }` (field types number, float, string or boolean, matched to columns by name); `[]` on error.
- **Request built-ins** (strings): `req.method()`, `req.path()`, `req.body()`, `req.query(name)`, `req.form(name)` (urlencoded field or multipart text field), `req.param(name)`, `req.header(name)`, `req.cookie(name)` (URL-decoded), `req.json(path)` (JSON body path such as `"text"`, `"user.name"`, `"items.0.code"`: strings decoded, numbers/booleans/null and objects/arrays as raw JSON text, `""` when missing); `req.file(name): bytes`, `req.fileName(name): string`, `req.fileType(name): string` for `multipart/form-data` uploads.
- **Response built-ins** (void): `res.status(code: number)`, `res.header(name, value)`, `res.cookie(name, value)` (`Set-Cookie: name=value; Path=/; HttpOnly; SameSite=Lax`), `res.cookie(name, value, options)` with literal options `secure`/`httpOnly` (boolean), `sameSite` (`"Lax"`/`"Strict"`/`"None"`), `maxAge` (seconds, number), `path` (string), `res.clearCookie(name)` (`Max-Age=0`), `res.html(body)`, `res.text(body)`, `res.json(body)`, `res.bytes(data: bytes, contentType: string)`, `res.redirect(url)` (302), `res.redirect(url, status: number)` (e.g. 303). A handler that does not respond yields `404 Not Found`, or `405 Method Not Allowed` with `Allow` when the path matches a route for another method.
- **Sessions** (in-memory, per server process): `session.get(key): string`, `session.set(key, value): void`, `session.destroy(): void`. The `BSSID` cookie is `<32 hex sid>.<unix expiry>.<HMAC-SHA256 hex>` signed with a random per-process secret, `Path=/; HttpOnly; SameSite=Lax`, sliding expiry `SESSION_TTL_SECONDS` (default 24 h); tampered or expired cookies count as no session; expired sessions are swept periodically. Values set are visible to `get` in the same request.
- **Security helpers:** `hashPassword(password: string): string` (scrypt N=2^15, r=8, p=1, 16-byte random salt, 32-byte key → `"scrypt$15$8$1$<salt hex>$<hash hex>"`), `verifyPassword(password, stored): boolean` (constant-time), `csrfToken(): string` (per-session 32-hex token, creates the session if needed), `csrfCheck(token: string): boolean` (constant-time).
- **Bytes and files** (relative to the working directory): `bytesLen(data): number`, `bytesAt(data, index): number` (`-1` out of range), `bytesToText(data): string`, `bytesFromText(text): bytes`, `bytesBase64(data): string`; `fileRead(path, fallback): string` / `fileWrite(path, text): void` (UTF-8 text), `fileReadBytes(path): bytes` (empty when unreadable) / `fileWriteBytes(path, data): boolean`. Allowed inside functions and at top level.
- **Environment:** `env(name: string): string` — value from the environment snapshot taken at startup (`""` when unset).
- **Templates:** `render(templatePath: string literal, data: object): string` compiles the HTML template at build time, type-checking field paths against the data object type. Template syntax: `{{ field }}` (HTML-escaped), `{{{ field }}}` (raw), `{% if field %}...{% else %}...{% endif %}`, `{% for item in items %}...{% endfor %}` with dotted paths relative to the data object or loop variables.
- **`.bhtml` pages:** `page(path: string literal): string` (inside functions only; server mode only) renders an HTML page with embedded BloodScript: `<?blood> ... <blood?>` code blocks, `<?blood= expr <blood?>` HTML-escaped echo and `<?blood!= expr <blood?>` raw echo; everything outside tags is literal HTML/CSS/JS. A page is compiled at build time into a top-level server function, so it can use `req`/`res`/`session`/`csrf*`/`db*`, top-level globals and functions, and `page("views/partial.bhtml")` partials (cycles and missing files are compile errors). `if`/`for` braces may open in one block and close in another; functions and imports cannot be declared inside pages; echo accepts `number`/`float`/`string`/`boolean`; diagnostics map back to the `.bhtml` file, line and column.
- `dom.*` and web mode are not available in server mode; server built-ins and `bytes` are not available in other modes.
- **Language features (Phase 13):** server-mode programs also support inline arrows/array pipelines, `switch`, `do...while`, `try/catch/throw`, optional types (`T?`, `??`, `== null` narrowing), `Map`/`Set`, general `JSON.parse`/`JSON.stringify`/`json*` accessors, the new string/Math/time built-ins, and multi-file `import`s (bundled into the server program). `throw` raises an error string caught by `try/catch`; an uncaught throw in a route handler becomes a request fault (`500 Internal Server Error`), logged like other faults.
- **Fault containment:** generated handler/template code wraps 64-bit integer arithmetic (so overflow wraps), checks integer division/modulo by zero and `MIN / -1`, and bounds-checks array index reads/writes. A violation records a request fault; the response becomes `500 Internal Server Error` (any earlier handler response is discarded), a `[bs] 500 <METHOD> <path> (<fault>)` line is logged, and the server keeps serving. Blood traps that are not covered (see [server.md](server.md)) abort the process — run under a supervisor.
- Runtime (implementation): requests are served concurrently by a pool of workers (`WORKERS` env, default 16, 1–64) sharing the state behind a mutex; the listener is non-blocking and polled by every worker. HTTP/1.1 keep-alive connections are reused until the client closes, sends `Connection: close`, or stays idle for `IDLE_TIMEOUT_MS` (default 5000 ms, checked in 100 ms poll slices); a whole request must arrive within `READ_TIMEOUT_MS` (default 10000 ms); bodies larger than `MAX_BODY_BYTES` (default 1048576) get `413 Payload Too Large`. `LOG_REQUESTS=1` logs `[bs] <METHOD> <path> <status> <ms>ms` per request. With `SHUTDOWN_TOKEN` set, `POST /__shutdown` with header `X-Shutdown-Token` stops accepting, finishes in-flight requests, closes connections and exits with code 0. `PORT` overrides `listen(port)`; `console.log(...)` prints to the server's stdout.

See [server.md](server.md) for details, runtime behavior, benchmark numbers and limits, and [deployment.md](deployment.md) for reverse-proxy, service and production-check recipes.

## 9d. Modules on the Blood backend (strict + server)

Relative `import { name, other as alias } from "./file.bs";` (`.bloodscript` or `.bs`, starting with `./` or `../`) works in every file-based Blood compile: `bloodscript run/build/check/emit/serve <file>`. The compiler bundles all imported modules into one Blood program before checking: every dependency module's top-level functions and globals are renamed with a `__modN_` prefix, imports are resolved to those prefixed names, and the entry module keeps its names (only entry functions are exported to WASM). Each module is loaded once; missing exports, cycles, duplicate/conflicting imports, nested imports and missing files are compile errors naming the module. Exported names of a module are its top-level functions and top-level `const` declarations (mutable top-level `let` stays private). The dependency module's top-level statements run before the importing module's top-level statements.

Web projects keep their own native ES module pipeline (`bloodscript dev`, `bloodscript web build`, `build --target js`; see [web.md](web.md)). `bloodscript emit --target js` works on a single file, and nested imports in web modules must be inside the project root. The WASM web backend does not support imports yet (rejected with a message naming `--backend js`).

## 10. Not in v0.1

`undefined`, `typeof`, `class`, `for...in`, `switch` fallthrough, labeled break/continue, `continue` crossing a `switch`, nested optional types (`T??`), non-string `Map` keys / `Set` elements, optional/chained member access (`x?.y`), storing closures or function values on the Blood backend (JavaScript backend only), `try`/`finally` or catching error objects other than strings, deep/destructuring assignment, spread syntax, default parameters/rest parameters, `for...of` over strings/maps, regex, bitwise operators, exponent `**`, `Date` objects, `delete`, `==` on arrays/objects/maps/sets, `console.error`.

JS-only extras (web mode, Phase 12): `async`/`await` + `Promise<T>`, `fetch`, timers, `localStorage`/`sessionStorage`, `Event` objects, `Element` handles, routing helpers, SSE/WebSocket clients, imports emitted as ES modules. On the WASM web backend the Phase 12 features and the Phase 13 language additions (arrows/callbacks, `switch`, `do...while`, `try/catch`, optionals/`null`/`??`, `Map`/`Set`, `JSON` values, the new array/string/Math/time helpers, imports) are rejected with diagnostics naming `--backend js`.
