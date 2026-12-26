# BloodScript for Visual Studio Code

Language support for BloodScript (`.bs`, `.bloodscript`), a JavaScript-inspired language built on
Blood.

## Features

- **Syntax highlighting** — TextMate grammar (`source.bloodscript`) for comments (including `///` and
  `/** */` doc comments), strings and template literals with `${...}` expressions, numbers,
  keywords, built-in types/namespaces/functions, function declarations, method calls, properties,
  user types, operators and punctuation.
- **`.bhtml` pages** — the `bhtml` language highlights HTML (with embedded CSS/JS) and BloodScript
  inside `<?blood> … <blood?>`, `<?blood= … <blood?>` and `<?blood!= … <blood?>` islands.
- **Language configuration** — line/block comments, bracket matching, auto-closing and surrounding
  pairs, indentation and folding rules.
- **Snippets** — `fn`, `test`, `fori`, `tryc`, `route`, `///`.
- **Language server client** — starts `bloodscript lsp` and wires live diagnostics (compile errors
  and lint warnings, including unsaved buffers), document formatting (`Format Document`),
  document symbols (functions and constants) and completion. Server-mode `.bloodscript` files are
  diagnosed in server mode (no false `req`/`res`/`dbOpen` errors); `.bhtml` page diagnostics are
  mapped to `.bhtml` lines/columns. Formatting, symbols and completion are not page-aware for
  `.bhtml` yet (diagnostics only).
- **Icons** — extension icon (core mark on a white rounded tile) and the **BloodScript Icons** file
  icon theme, which maps `.bs`, `.bloodscript` and `.bhtml` to the crisp 16px core-mark icon while
  keeping the built-in Seti icon set (384 icon definitions) for all other files.

## Requirements

- VS Code 1.80 or newer (VS Code, VS Codium, or another compatible editor).
- For diagnostics, formatting, symbols and completion, the `bloodscript` launcher must be on `PATH`,
  or set `bloodscript.path` to the full path of the `bloodscript` launcher (for example
  `bin\bloodscript.cmd` in the BloodScript repository on Windows). Syntax highlighting, snippets
  and file icons work without it.
- The extension activates when a BloodScript file is opened or a BloodScript language feature is
  used.

## Installation

From a packaged `.vsix`:

```powershell
code --install-extension bloodscript-0.1.0.vsix
# VS Code Insiders:
code-insiders --install-extension bloodscript-0.1.0.vsix
```

Or in the editor: **Extensions → … → Install from VSIX…**, then reload the window.

For local development, copy this folder to `<user data>/extensions/bloodscript.bloodscript-0.1.0`
and reload.

## File icon theme

Run **File Icon Theme** from the Command Palette and choose **BloodScript Icons** to show the
BloodScript core-mark icon on `.bs`/`.bloodscript`/`.bhtml` files. The theme bundles VS Code's
built-in Seti icon theme (see `ThirdPartyNotices.txt`) plus the BloodScript additions, so other
file types keep their icons.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `bloodscript.path` | `bloodscript` | Path to the BloodScript launcher used to start `bloodscript lsp`. On Windows, `.cmd` launchers and bare command names are run through a shell. |

## Notes and limits

- Syntax highlighting is regex-based (TextMate); there are no semantic tokens or context-aware
  completion yet. Diagnostics and errors come from the language server.
- Imported-module diagnostics are reported at the entry file's position with the module name in the
  message.
- This extension is alpha software, not published to a marketplace; install it from the `.vsix`.

## License

MIT. See the `LICENSE` file for the project license and `ThirdPartyNotices.txt` for the bundled
Seti icon theme notices.
