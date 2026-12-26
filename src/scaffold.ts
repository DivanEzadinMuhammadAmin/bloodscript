// Project scaffolding for `bloodscript new <dir> [--template script|web|server|package]`.
import fs from 'node:fs';
import path from 'node:path';

export type ScaffoldTemplate = 'script' | 'web' | 'server' | 'package';

export interface ScaffoldResult {
  dir: string;
  name: string;
  template: ScaffoldTemplate;
  files: string[];
  next: string;
}

function scriptFiles(name: string): Record<string, string> {
  return {
    'main.bs': `// ${name} - BloodScript script
function greeting(who: string): string {
    return "Hello, " + who + "!";
}

console.log(greeting("BloodScript"));
`,
    'README.md': `# ${name}

A BloodScript script project.

\`\`\`powershell
bloodscript run main.bs
bloodscript build main.bs -o ${name}.exe
\`\`\`
`,
  };
}

function webFiles(name: string): Record<string, string> {
  return {
    'index.html': `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${name}</title>
  <link rel="stylesheet" href="/style.css" />
</head>
<body>
  <main>
    <h1>${name}</h1>
    <p>Count: <strong id="count">0</strong></p>
    <button id="inc" type="button">Add one</button>
  </main>
  <script type="module" src="/app.js"></script>
</body>
</html>
`,
    'style.css': `:root { color-scheme: light dark; font-family: system-ui, sans-serif; }
body { margin: 0; display: grid; place-items: center; min-height: 100vh; }
main { text-align: center; padding: 2rem; }
button { font: inherit; padding: 0.5rem 1.1rem; cursor: pointer; border-radius: 0.5rem; }
`,
    'app.bloodscript': `// ${name} - BloodScript web app (dom.* works on both the JavaScript and WASM web backends)
let count = 0;

function render(): void {
    dom.setText("count", \`\${count}\`);
}

function increment(): void {
    count += 1;
    render();
}

dom.on("inc", "click", increment);
render();
`,
    'README.md': `# ${name}

A BloodScript web project (\`index.html\` + \`style.css\` + \`app.bloodscript\`).

\`\`\`powershell
bloodscript dev .                      # http://127.0.0.1:4321/
bloodscript dev . --backend wasm       # same app compiled to WebAssembly through Blood
bloodscript web build . -o dist        # static site
\`\`\`
`,
  };
}

function serverFiles(name: string): Record<string, string> {
  return {
    'server.bloodscript': `// ${name} - BloodScript server (native HTTP executable compiled by Blood)
function home(): void {
    res.html("<h1>${name}</h1><p>BloodScript server is running. Try <a href=\\"/hello/world\\">/hello/world</a> or <a href=\\"/api/hello/world\\">/api/hello/world</a>.</p>");
}

function hello(): void {
    let who = req.param("name");
    res.text("Hello, " + who + "!");
}

function apiHello(): void {
    let who = req.param("name");
    res.json("{\\"message\\": " + jsonString("Hello, " + who + "!") + "}");
}

route("GET", "/", home);
route("GET", "/hello/{name}", hello);
route("GET", "/api/hello/{name}", apiHello);
listen(8080);
`,
    'README.md': `# ${name}

A BloodScript server project.

\`\`\`powershell
bloodscript serve server.bloodscript --port 8080
bloodscript build server.bloodscript --target server -o server.exe
\`\`\`

Open http://127.0.0.1:8080/ after starting the server.
`,
  };
}

function packageFiles(name: string): Record<string, string> {
  const manifest = {
    name,
    version: '0.1.0',
    entry: 'index.bs',
    deps: {},
  };
  return {
    'bloodscript.json': JSON.stringify(manifest, null, 2) + '\n',
    'index.bs': `/// Greets someone by name.
function greet(who: string): string {
    return "Hello, " + who + "!";
}
`,
    'index.test.bs': `import { greet } from "./index.bs";

function testGreet(): void {
    assertEq(greet("Blood"), "Hello, Blood!", "greeting");
}

test("greet", testGreet);
`,
    'README.md': `# ${name}

A local BloodScript library package.

\`\`\`powershell
bloodscript test                 # runs index.test.bs
\`\`\`

Use it from another project in the same repo/disk:

\`\`\`powershell
bloodscript pkg init
bloodscript pkg add ${name} ../${name}
\`\`\`

Then import from BloodScript:

\`\`\`js
import { greet } from "${name}";
console.log(greet("world"));
\`\`\`
`,
  };
}

export function createProject(dir: string, template: ScaffoldTemplate): ScaffoldResult {
  const abs = path.resolve(dir);
  const name = path.basename(abs);
  const files = template === 'script' ? scriptFiles(name) : template === 'web' ? webFiles(name) : template === 'server' ? serverFiles(name) : packageFiles(name);
  if (fs.existsSync(abs)) {
    if (!fs.statSync(abs).isDirectory()) throw new Error(`'${dir}' exists and is not a directory`);
    if (fs.readdirSync(abs).length > 0) throw new Error(`directory '${dir}' is not empty`);
  } else {
    fs.mkdirSync(abs, { recursive: true });
  }
  const created: string[] = [];
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(abs, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
    created.push(rel);
  }
  const next =
    template === 'web'
      ? `bloodscript dev ${dir}`
      : template === 'server'
        ? `bloodscript serve ${path.join(dir, 'server.bloodscript')}`
        : template === 'package'
          ? `cd ${dir} && bloodscript test`
          : `bloodscript run ${path.join(dir, 'main.bs')}`;
  return { dir: abs, name, template, files: created, next };
}
