# Daily Focus — JavaScript-backend task board

A small interactive task board built with **HTML + CSS + BloodScript** on the JavaScript web backend:

- `index.html` — markup with IDs the script controls
- `style.css` — responsive light/dark design
- `app.bs` — BloodScript logic: add/toggle/delete/clear tasks, All/Open/Done filters, stats + progress bar, live UTC clock, `localStorage` persistence, theme toggle

`app.bs` is compiled to `app.js` (an ES module) on request by the dev server and runs in the browser. No dependencies, no bundler.

## Run

From the repository root (after `. .\scripts\env.ps1`):

```powershell
bloodscript dev examples/apps/task-board-js
# open http://127.0.0.1:4321/
```

Or from this folder:

```powershell
bloodscript dev .
```

Static build:

```powershell
bloodscript web build . -o dist
```

See also: [`../task-board-server`](../task-board-server) — the same board on the native Blood backend with `.bhtml` pages and SQLite (zero JavaScript).
