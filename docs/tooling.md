# BloodScript Tooling (Phase 14)

Phase 14 adds the everyday developer tools around the compiler: a formatter, a linter, a native test runner, an API doc generator, project scaffolding, local packages, and a VS Code grammar/snippets extension. Everything runs from the same `bloodscript` CLI (or `node src/cli.ts ...` without `env.ps1`).

```powershell
bloodscript new my-app                         # scaffold a script project
bloodscript fmt src/                           # format .bs/.bloodscript files in place
bloodscript lint src/                          # unused variables/imports, unreachable code
bloodscript test                               # run *.test.bs / *.test.bloodscript files
bloodscript doc src/index.bs -o docs/api.md    # Markdown API reference from doc comments
bloodscript pkg init && bloodscript pkg add mylib ../mylib
bloodscript repl                               # interactive REPL (persistent session)
bloodscript lsp                                # stdio language server for editors
```

Phase 15 adds the REPL, the LSP server / VS Code LSP client, fuzzing/soak hardening and platform checks — see [hardening.md](hardening.md).

## `bloodscript fmt [paths...] [--check|--stdout]`

Token-based, comment-preserving formatter. Default behavior writes formatted files in place; directories are searched recursively for `*.bs` and `*.bloodscript` (skipping `node_modules`, `.git`, `dist`, `build`, `toolchain`, `vendor`).

- Canonical style: 4-space indentation, one statement per line, spaces around binary operators, `, ` / `: ` / `; ` spacing, no space before `, ; : ) ] .`, compact optional suffixes (`string?`, `number?[]`), tight generic type arguments (`Map<string, number>`, `Set<string>`), spaces inside inline object literals (`{ a: 1, b: "x" }`), `} else {` / `} catch {` / `} while (...)` on one line.
- Comments are preserved: `//` comments stay on the same line when they trailed code; `///` and `/** ... */` doc comments are re-indented; at most one blank line is kept between statements.
- String literals, template literals (interiors are not reformatted), numbers and identifiers are kept verbatim; formatting never changes the token stream and is idempotent (`fmt(fmt(x)) == fmt(x)`).
- `--check`: print `would reformat <file>` for each file that differs and exit `1` when changes are needed (`0` when everything is already formatted). Nothing is written.
- `--stdout`: print the formatted result for a single file (does not modify it).
- Lexical errors are reported as `file:line:col: error: ...` and exit `1`.
- Limits: it does not wrap long lines (lists stay on one line unless comments force breaks), does not add or remove semicolons, and does not sort imports/fields. Formatting uses lexical brace classification (blocks vs object/type literals) with heuristics; review large diffs before committing.

## `bloodscript lint [paths...]`

Fast AST-only linter (no type information required, so it still works on files with type errors). Rules:

| Rule | What it reports |
| --- | --- |
| `unused-variable` | local `let`/`const` (including `for` init bindings) never read. Params, loop bindings, catch variables, top-level declarations and names starting with `_` are exempt. Assignment-only variables (`x = 1` without a read) are still unused. |
| `unused-import` | `import { name }` bindings never referenced. Names starting with `_` are exempt. |
| `unreachable-code` | statements after `return`, `throw`, `break` or `continue` in the same block, and after an `if`/`switch`/`try` where every branch terminates. |

Output: `file:line:col: warning: message [rule]` per finding, then `lint: N problem(s) in M file(s)` (or `lint: N file(s) clean`). Exit code is `1` when any warning or parse error is found, `0` otherwise. Syntax errors are printed as `file:line:col: error: ...` on stderr.

## `bloodscript test [paths...] [--backend blood|js] [--filter substring]`

Discovers `*.test.bs` / `*.test.bloodscript` under the given paths (default `.`); explicitly named files are run even if they don't match the pattern. Each file is compiled in **test mode** with relative/package imports bundled, then executed as a standalone program via Blood (`--backend blood`, the default) or Node (`--backend js`).

Test-mode built-ins (available only in test mode; elsewhere they report a hint):

```js
function testAdd(): void {
    assertEq(add(2, 3), 5, "add works");
    assert(add(1, 1) == 2, "math still works");
}

test("add", testAdd);          // top-level: name string literal + handler function name
```

- `test(name, handler)` — top-level registration; `handler` must be a top-level function taking no parameters and returning `void`. Registration order is execution order. Handlers run after the file's top-level statements. Top-level statements of the test file (and of imported modules) run once before the tests, as usual.
- `assert(condition: boolean, message: string)` — throws `"assertion failed: " + message` when `condition` is false.
- `assertEq(actual, expected, message)` — `actual` and `expected` must both be `number`, `float`, `string` or `boolean`; when unequal, throws `"assertEq failed: " + message + " (got " + actual + ", expected " + expected + ")"`. Floats format like JavaScript (`2.0` → `2`). Both sides are evaluated once.
- Errors are ordinary BloodScript string errors: a test fails when its handler throws (via `assert`, `assertEq`, `throw`, or a called function). A `try/catch` inside a test can catch assertion failures (useful for testing failure paths).
- `--filter <substring>` keeps only tests whose name contains the substring (compile-time filter).
- Output (identical for both backends):

```
# path/to/math.test.bs
ok 1 - add
not ok 2 - divide: assertion failed: zero
1..2
# tests 2
# pass 1
# fail 1
# total: 1 file, 2 tests, 1 passed, 1 failed
```

  `console.log` inside a test handler prints directly to stdout (interleaved with the runner lines). A process crash without a `not ok` line marks the run failed. Exit code is `1` if any test failed or a file crashed/failed to compile, `0` when all selected tests passed.
- Limits: no async tests, no per-test hooks/timeouts, no parallel test files, no snapshot/coverage reporting; test failures are only string messages. `test()` registrations inside imported library modules also run (handy for package self-tests, but library modules shipped to apps should keep tests in `*.test.bs` files).

## `bloodscript doc <paths...> [-o out.md]`

Generates Markdown API reference pages from top-level `function` and `const` declarations and the doc comment immediately above them:

- `/// line comments` (consecutive lines), or
- a `/** ... */` block comment.

```js
/// Adds two numbers.
function add(a: number, b: number): number { return a + b; }

/** Greets someone (or "nobody" for null). */
function greet(name: string?): string { ... }

/// The answer.
const answer: number = 42;
```

Output has `# BloodScript API: <path>`, `## Functions` (`### \`function name(params): return\``), and `## Constants` (`### \`const name: type\``), with doc text below each entry. Multiple files are separated by `---`. Type annotations print optional/array/Map/Set/function/object types. Without `-o` the Markdown goes to stdout; with `-o` the file (and parent directories) is written and the command prints `ok: wrote <out> (N files)`.

Limits: only top-level functions and `const`s are documented; unannotated `const`s show no type; there is no cross-linking, HTML output, or inferred signature info.

## `bloodscript new <dir> [--template script|web|server|package]`

Scaffolds a new project in `<dir>` (must not exist or must be an empty directory; existing non-empty directories are refused):

| Template | Files | Next step |
| --- | --- | --- |
| `script` (default) | `main.bs`, `README.md` | `bloodscript run <dir>/main.bs` |
| `web` | `index.html`, `style.css`, `app.bloodscript` (counter using `dom.*`), `README.md` | `bloodscript dev <dir>` |
| `server` | `server.bloodscript` (routes `/`, `/hello/{name}`, `/api/hello/{name}`), `README.md` | `bloodscript serve <dir>/server.bloodscript` |
| `package` | `bloodscript.json`, `index.bs`, `index.test.bs`, `README.md` | `cd <dir> && bloodscript test` |

## Local packages: `bloodscript.json` and `bloodscript pkg`

`bloodscript.json` is a small project manifest:

```json
{
  "name": "myapp",
  "version": "0.1.0",
  "entry": "main.bs",
  "deps": {
    "greetlib": "../greetlib"
  }
}
```

Commands (run in a project containing `bloodscript.json`, or a subdirectory of it):

- `bloodscript pkg init [name]` — create `bloodscript.json` (name defaults to the directory name).
- `bloodscript pkg add <name> <path>` — add/update a local dependency (path relative to the manifest; the path is stored as a relative POSIX path).
- `bloodscript pkg remove <name>` — remove a dependency.
- `bloodscript pkg list` — list `name -> path` entries sorted by name (or `no dependencies`).

Bare imports resolve through the nearest `bloodscript.json` (searching upward from the importing file) on **native Blood builds** (`run`, `build`, `check`, `emit`, `serve`, tests):

```js
import { greet } from "greetlib";              // package entry
import { shout } from "greetlib/util/shout.bs"; // file inside the package
```

- Package entry (`import ... from "name"`): if the dep path is a file, that file is used (must end in `.bs`/`.bloodscript`); if it is a directory, its own `bloodscript.json` `"entry"` (relative to that directory) is used, otherwise `index.bs`, then `index.bloodscript`.
- Submodule (`import ... from "name/rest.bs"`): resolves `<dep path>/<rest>`; the path must stay inside the package directory and resolve to a `.bs`/`.bloodscript` file.
- Dependencies of a dependency are resolved from that dependency's own nearest manifest, so local packages can have their own `deps`.
- Unknown packages, missing paths/entries and path escapes are compile errors naming the manifest and suggesting `bloodscript pkg add <name> <path>`.
- Existing bundler rules apply: exports are top-level functions and `const`s; duplicate names, cycles and missing exports are compile errors; module functions are prefixed `__modN_` in the merged program.
- Limits: local path dependencies only — no registry, downloads, semver resolution or lockfile; web projects keep relative imports only (bare specifiers get a clear error pointing at native builds); `bloodscript pkg` does not rewrite source imports or install anything.

## Editor support and syntax highlighting (`editors/`)

A lightweight VS Code extension (plain JSON, no build step) contributes the `bloodscript` language for `.bs`/`.bloodscript`, a TextMate grammar (`source.bloodscript`: doc/line/block comments, strings/templates with nested `${...}` expressions, numbers, keywords, declared built-in types, built-in namespaces and functions, function declarations/method calls, properties, user types, operators, punctuation), language configuration (comments, brackets, auto-closing/surrounding pairs, indentation/folding rules), snippets (`fn`, `test`, `fori`, `tryc`, `route`, `///`), a 128x128 brand icon, a file icon theme for `.bs`/`.bloodscript` and a small LSP client (`extension.js`: diagnostics, formatting, symbols, completion). The same TextMate grammar is consumed by Shiki; `editors/prism/bloodscript.js` and `editors/highlightjs/bloodscript.cjs` provide grammars for Prism.js and highlight.js v11. A prepared GitHub Linguist submission kit (proposed `languages.yml` entry for `.bloodscript` only, MIT samples, and the `.bs` extension conflict with Bikeshed/Bluespec BH/BrighterScript) is in [editors/linguist/LINGUIST.md](../editors/linguist/LINGUIST.md); it is not submitted, so GitHub still renders `.bs`/`.bloodscript` as plain text. See [editors/README.md](../editors/README.md) for usage, install steps and highlighter limits.

## Tests & limits

`tests/tooling.test.ts` (13 tests) covers formatter output/idempotence/token preservation (including every example file), formatter CLI flags, linter rules + CLI, test runner on Blood and JS backends (passing, failures, `--filter`, modules, type errors), doc generation, all scaffold templates (compiled/built), local package commands + bare imports + escape/unknown errors, the editor extension JSON/brand assets, syntax highlighting (TextMate tokenizer checks, Prism/highlight.js grammar structure, Shiki docs, Linguist kit samples compiled/checked) and CLI help.

Not included yet: package registry/version resolution, docs site generator, self-hosting, or a JS-target test backend beyond Node script execution; the LSP and REPL are covered in the Phase 15 guide and [LIMITS.md](../LIMITS.md). See the roadmap in the [README](../README.md).
