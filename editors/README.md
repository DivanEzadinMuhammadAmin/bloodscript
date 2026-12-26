# Editor support

## VS Code / VS Codium

`editors/vscode/` is a dependency-free VS Code extension:

- the `bloodscript` language for `.bs`/`.bloodscript` files and the `bhtml` language for `.bhtml` pages (HTML with `<?blood> ... <blood?>` code islands and `<?blood= ... <blood?>` / `<?blood!= ... <blood?>` echoes),
- a TextMate grammar (`syntaxes/bloodscript.tmLanguage.json`, scope `source.bloodscript`) covering doc/line/block comments, strings and template literals with nested `${...}` expressions (including object braces), numbers, keywords, built-in types and namespaces, function declarations/method calls, properties, user types, operators and punctuation, and a second grammar (`syntaxes/bhtml.tmLanguage.json`, scope `text.html.bhtml`) that highlights `.bhtml` as HTML (embedding the built-in `text.html.basic` grammar for HTML/CSS/JS) with the BloodScript grammar embedded inside `<?blood>` / `<?blood=` / `<?blood!=` tags,
- language configuration (line/block comments, brackets, auto-closing pairs, surrounding pairs, indentation rules),
- snippets (`fn`, `test`, `fori`, `tryc`, `route`, `///`),
- a small LSP client (`extension.js`) that starts `bloodscript lsp` and wires:
  - live diagnostics (compile errors and lint warnings; updates on open/change/save with unsaved buffers and imports; server-mode `.bloodscript` files are checked in server mode when they use server built-ins or start with `// @server`; `.bhtml` pages are checked with the nearest `server.bloodscript`/`server.bs` program or standalone, with diagnostics mapped to the `.bhtml` file/line/column and published under the page URI),
  - document formatting (`Format Document` uses `bloodscript fmt`),
  - document symbols (functions and constants),
  - completion for keywords, types, built-ins and top-level names in the current file,
- a brand icon (`icon.png`, 128×128 PNG generated from `assets/icon-tile.svg`, which places the new **core** mark on a white rounded tile) and a **full file icon theme** (`bloodscript-icon-theme.json`, label "BloodScript Icons"): the built-in VS Code Seti icon theme (font `icons/seti.woff`, 380+ file/extension/language mappings for `.js`, `.json`, `.md`, etc., MIT notice in `ThirdPartyNotices.txt`) plus the BloodScript icon mapping `.bs`, `.bloodscript` and `.bhtml` to `icons/bloodscript-file.svg` — the core mark redrawn crisply for 16px (gradient drop `#E5243F` → `#8E0B21`, thick `{ }` braces and inner drop cutouts) — in both the base and `light` associations. `bloodscript-file-light.svg` (`#E5243F` → `#A4132A`) and `bloodscript-file-dark.svg` (`#FF6B78` → `#E5243F`) are deeper/brighter color variants kept for custom themes. Because the base icon set is included, switching to **BloodScript Icons** keeps icons for all other files instead of turning them generic.

The master mark lives in `assets/icon.svg` (the cleaned new **core** logo: gradient drop with braces and an inner drop, no embedded metadata); the horizontal logos are `assets/logo-light.svg` and `assets/logo-dark.svg` (used in the README header). Alternates and the local-only reference archives (`assets/newlogos/`, `assets/source/old/`, gitignored and not committed) are documented in `assets/README.md`. Select **BloodScript Icons** via `File Icon Theme` in VS Code to get the `.bs`/`.bloodscript`/`.bhtml` file icon. The theme is generated from VS Code's `resources/app/extensions/theme-seti` assets; if you regenerate it, keep the `light.fileExtensions` mappings for `.bs`/`.bloodscript`/`.bhtml` in sync with the base ones.

The server command defaults to `bloodscript`; if the launcher is not on `PATH`, set the `bloodscript.path` setting to the full path of `bin\bloodscript.cmd` or `node` + script? Use the wrapper `bin\bloodscript.cmd` (after `scripts\env.ps1`) or a small shim script that runs `node <repo>/src/cli.ts`.

Install from the packaged VSIX — download `bloodscript-0.1.0.vsix` from [GitHub Releases](https://github.com/DivanEzadinMuhammadAmin/bloodscript/releases/latest), or build it locally as shown below:

```powershell
code --install-extension bloodscript-0.1.0.vsix
# or VS Code Insiders:
code-insiders --install-extension bloodscript-0.1.0.vsix
```

Or in the editor: **Extensions → … → Install from VSIX…**, then reload. The VSIX is attached to GitHub Releases rather than committed (it is listed in `.gitignore`); rebuild it after changing the extension (output goes to `editors\bloodscript-0.1.0.vsix`):

```powershell
cd editors\vscode
npx --yes @vscode/vsce package --allow-missing-repository --out ..\bloodscript-0.1.0.vsix
```

Install for local development by copying the folder:

```powershell
# Windows (copy into the extensions folder; use .vscode-insiders for VS Code Insiders)
Copy-Item -Recurse editors\vscode "$env:USERPROFILE\.vscode\extensions\bloodscript.bloodscript-0.1.0"
# then reload VS Code
```

`editors/vscode/README.md` is the extension's marketplace/VSIX readme; `LICENSE` and `ThirdPartyNotices.txt` are bundled so installers keep the notices.

## Language server (`bloodscript lsp`)

`bloodscript lsp` speaks LSP over stdio (JSON-RPC with `Content-Length` framing) and has no dependencies. It is started automatically by the VS Code extension, or can be wired into any LSP-capable editor:

```powershell
bloodscript lsp
```

Capabilities: `textDocumentSync: 1` (full), `documentFormattingProvider`, `documentSymbolProvider`, `completionProvider` (trigger `.`). Diagnostics come from `diagnoseFile` (bundling + checking + lint) using open-buffer overlays, so unsaved edits are reflected. Note: errors inside imported modules are reported against the entry file's position (the protocol message carries the module hint in its text).

The grammar is plain TextMate JSON, so it can also be reused by other editors that accept `.tmLanguage.json` files (Sublime Text, TextMate, etc.) and by Shiki.

## Syntax highlighting outside VS Code

All grammars below describe the same v0.1 language surface and are plain files with no build step.
They are regex-based highlighters (TextMate, Prism, highlight.js); they color tokens, not types,
and are not a substitute for the LSP's diagnostics.

### Shiki (docs sites, Markdown code fences)

Shiki loads the VS Code TextMate grammar directly. See [`shiki/README.md`](shiki/README.md) for a
ready-to-copy `createHighlighter` snippet; register it as `bloodscript` (and optionally `bs`) and
tag code fences as ` ```bloodscript `.

### Prism.js

Load Prism first, then the grammar; it registers `Prism.languages.bloodscript` and the `bs` alias:

```html
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/prismjs@1/themes/prism.css">
<script src="https://cdn.jsdelivr.net/npm/prismjs@1/prism.js"></script>
<script src="editors/prism/bloodscript.js"></script>
<pre><code class="language-bloodscript">function main(): void {}</code></pre>
```

In Node / bundlers, set `globalThis.Prism = require('prismjs')` and then import
`editors/prism/bloodscript.js`.

### highlight.js (v11+)

`editors/highlightjs/bloodscript.cjs` is a CommonJS/browser/AMD grammar with no highlight.js helper
dependencies:

```js
const hljs = require('highlight.js');
hljs.registerLanguage('bloodscript', require('./editors/highlightjs/bloodscript.cjs'));
hljs.highlight(code, { language: 'bloodscript' }); // alias: 'bs'
```

For ESM, `import bloodscript from './editors/highlightjs/bloodscript.cjs'`. For a plain browser
script tag, load `bloodscript.cjs` after highlight.js and call
`hljs.registerLanguage('bloodscript', globalThis.bloodscript)`.

### GitHub Linguist (GitHub.com highlighting)

GitHub uses Linguist, not the files above. The submission kit — proposed `languages.yml` entry,
two MIT samples, the `.bs` extension conflict (already used by Bikeshed, Bluespec BH and
BrighterScript, so only `.bloodscript` is proposed) and the usage-threshold checklist — is in
[`linguist/LINGUIST.md`](linguist/LINGUIST.md). It is **not submitted**; GitHub currently renders
`.bs`/`.bloodscript` files as plain text, and code fences stay untagged until the entry is accepted.

### `.bhtml` pages (PHP-style)

`.bhtml` files mix plain HTML/CSS/JS with BloodScript islands:

- `<?blood> ... <blood?>` — server-side code block
- `<?blood= expr <blood?>` — HTML-escaped echo
- `<?blood!= expr <blood?>` — raw echo

They are compiled into a native Blood server executable by `page("views/page.bhtml")` (see
`docs/server.md`). VS Code opens `.bhtml` as the `bhtml` language (HTML highlighting with embedded
BloodScript inside the tags, snippets, the red drop icon, and mapped server-mode diagnostics from
the LSP). The LSP does not yet format, document-symbol or complete `.bhtml` page structure; see
`LIMITS.md`.

### Known highlighter limits

- Highlighters are regex-based: no type checking, no semantic scopes for user-defined symbols,
  no cross-module knowledge. The LSP provides diagnostics separately.
- The `text.html.bhtml` grammar is VS Code/TextMate only; the Prism.js, highlight.js and Shiki
  material covers single-language BloodScript files, not mixed `.bhtml` pages.
- The VS Code extension is not packaged or published to the marketplace; other editors use the raw
  `.tmLanguage.json` (or the Prism/highlight.js grammars).
- Doc comments (`///`, `/** */`) are colored like comments; doc-tag highlighting inside comments is
  not implemented.
- The Prism and highlight.js grammars are validated structurally and with regex checks in
  `tests/tooling.test.ts`; only the TextMate grammar is exercised by the test tokenizer, and Shiki /
  real Prism / highlight.js runtimes are not installed in this repository.
