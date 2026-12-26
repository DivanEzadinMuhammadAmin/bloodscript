# Daily Focus — `.bhtml` server task board (zero JavaScript)

The same task board as [`../task-board-js`](../task-board-js), rebuilt PHP-style for BloodScript **server mode**:

- `server.bloodscript` — routes, CSRF checks, form handlers, SQLite setup (`demo.db`)
- `views/board.bhtml` — HTML with BloodScript islands: `<?blood> … <blood?>` code blocks, `<?blood= expr <blood?>` escaped echoes, `<?blood!= expr <blood?>` raw echoes. Page-local logic queries SQLite, computes stats/progress and renders the list on the server.
- `public/style.css` — static stylesheet served under `/assets/`

There is **no JavaScript** in the browser: every action is a normal HTML form POST followed by a `303` redirect. The page is compiled into a native Blood executable via `page("views/board.bhtml")`.

## Run

From this folder (after `. .\scripts\env.ps1`; the first build takes ~25–30 s and creates `demo.db` on first run):

```powershell
bloodscript serve server.bloodscript --port 8080
# open http://127.0.0.1:8080/
```

Notes:
- **Run from this folder** (`cd examples/apps/task-board-server` first): `serve` starts the compiled server with the current working directory, and `demo.db` + `public/` resolve relative to it. Running `serve examples/apps/...` from the repository root would create `demo.db` in the root and serve no CSS.
- The build needs Blood + Clang/LLVM; database servers automatically lock Blood's `sql`/`sql.sqlite` packages (network or warm Blood package cache; the CLI retries `--offline` automatically).
- Delete `demo.db` to reset the board.
- Use Chromium/DevTools with JavaScript disabled to confirm the page still works fully.
