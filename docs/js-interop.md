# JavaScript Interop (Phase 4)

BloodScript programs can interoperate with JavaScript in two ways:

1. **JavaScript backend** (`--target js`): the same `.bs` program is emitted as an ES module that runs on Node.js and in browsers. JavaScript can import its functions, and the module can use the whole JS ecosystem.
2. **WebAssembly exports** (`--target wasm32-unknown`): BloodScript functions are compiled by Blood to WebAssembly with `@export` wrappers; a generated `.mjs` loader exposes them as plain JavaScript functions.

```
                     ┌── blood build ──▶ native executable
 app.bs ─▶ compiler ─┼── --target js ──▶ ES module (.mjs) ──▶ Node / browsers / npm
                     └── --target wasm32-unknown ──▶ .wasm + .mjs loader (exported functions)
```

## 1. JavaScript backend (`--target js`)

```powershell
bloodscript build examples/tour.bs --target js -o tour.mjs
node tour.mjs                              # runs the program body
bloodscript emit examples/fib.bs --target js   # print the JS module
```

The generated module:

- runs the top-level program body only when executed directly (`node file.mjs`); importing it from another module does not run `main`;
- exports every BloodScript function under its original name:

```js
// caller.mjs
import { fib, fibIter } from "./fib.mjs";
console.log(fib(10));      // 55
```

Semantics kept identical to the Blood backend:

- arrays and objects have **value semantics**: reads of array/object values emit `structuredClone(...)` (JavaScript references would otherwise alias);
- integer `/` truncates (`Math.trunc(a / b)`) when the operands are `number`; `float` division is ordinary JS division;
- `==` / `!=` become `===` / `!==` (BloodScript operands always have the same type);
- `console.log(...)` maps directly to JS `console.log(...)`;
- templates become JS template literals with equivalent interpolation.

Known differences of the JS backend (JS numbers are IEEE doubles):

- integers are safe up to 2^53; there is no i64 overflow/bounds trap;
- Blood prints whole floats as `7.0` in interpolation, JS prints `7`;
- `string.length` is UTF-16 code units in JS but UTF-8 bytes in Blood.

## 2. WebAssembly exports (`--target wasm32-unknown`)

Every top-level BloodScript function that

- has **no stdio effects** (does not call `console.log` directly or transitively), and
- takes and returns only `number`, `float`, `boolean` (return may be `void`)

is exported from the WebAssembly module built by Blood, and a loader `<name>.mjs` is written next to `<name>.wasm`.

```powershell
bloodscript build examples/lib.bs --target wasm32-unknown -o lib.wasm
# ok: built bs_script -> ...\lib.wasm
# ok: wrote ...\lib.mjs (WebAssembly loader exporting: add, fib, gcd, half, hypotenuseSquared, isPositive, isEven, clamp, choose)

node -e "import('./lib.mjs').then(m => console.log(m.fib(10)))"   # 55
```

```js
// caller.mjs (Node)
import { add, fib, gcd, half, isPositive, choose } from "./lib.mjs";
add(2, 3);            // 5
fib(10);              // 55
half(5);              // 2.5 (float)
isPositive(-3);       // false (boolean)
choose(true, 7, 8);   // 7 (boolean parameter)
```

Browser usage (the loader also accepts raw bytes):

```js
import { instantiate } from "./lib.mjs";
const bytes = await (await fetch("./lib.wasm")).arrayBuffer();
const mod = await instantiate(bytes);
mod.fib(10); // 55
```

Boundary rules:

| BloodScript type | Blood/WASM type | JS value through the loader |
| --- | --- | --- |
| `number` | `i64` | JS `number` (converted to/from `BigInt` at the boundary; integers only) |
| `float` | `f64` | JS `number` |
| `boolean` | `bool` | JS `boolean` |
| `void` return | unit | `undefined` |

Exported symbol names inside the WebAssembly module are `bs_<functionName>` (for example `bs_fib`); the loader wraps them with the conversions above. Functions with `string`, array, object, or void-parameter shapes are **not** exported in v0.1 — they stay internal to the BloodScript program. `console.log` output is not available inside a `wasm32-unknown-unknown` module (freestanding target); use `--target wasm32-wasi` or the JavaScript backend for scripts that print.

What the generated wasm exports: the `bs_*` functions, `memory`, `blood_alloc`, `blood_free`, `__wasm_call_ctors` (called by the loader).

## 3. Current limits

- JavaScript → BloodScript is supported in both directions (import JS-backend modules, or call WASM exports).
- BloodScript → arbitrary JavaScript host APIs (DOM, `fetch`, npm imports from inside `.bs` source) is not part of v0.1 syntax yet; it arrives with the web layer (Phase 5).
- The JavaScript backend has no type annotations at runtime and no `BigInt`; it is plain ES2022.

## Tests

`tests/js-backend.test.ts` (13 tests, no Blood needed) runs every example through the JS backend and compares its output with the Blood backend, imports functions from generated modules, checks exports and semantics. `tests/e2e.test.ts` adds Blood-compiled WASM export + loader tests.
