# BloodScript for Shiki (docs sites and Markdown code blocks)

Shiki uses TextMate grammars, so there is no separate grammar to maintain: load the single
VS Code grammar from [`../vscode/syntaxes/bloodscript.tmLanguage.json`](../vscode/syntaxes/bloodscript.tmLanguage.json)
and register it as `bloodscript` (optionally also as `bs`).

```js
// ESM (Node, VitePress, Astro, Eleventy, etc.); requires `shiki` installed in that project.
import { readFileSync } from 'node:fs';
import { createHighlighter } from 'shiki';

const grammar = JSON.parse(
  readFileSync(new URL('../vscode/syntaxes/bloodscript.tmLanguage.json', import.meta.url), 'utf8'),
);

const highlighter = await createHighlighter({
  themes: ['github-dark', 'github-light'],
  langs: [
    { ...grammar, name: 'bloodscript' },
    { ...grammar, name: 'bs' },
  ],
});

const html = highlighter.codeToHtml('function main(): void {\n    console.log("hi");\n}', {
  lang: 'bloodscript',
  theme: 'github-dark',
});
```

Then tag documentation code fences as ` ```bloodscript ` or ` ```bs `.

Status: the grammar structure is covered by `tests/tooling.test.ts` (including a small TextMate
tokenizer check), but this Shiki snippet itself is not executed in the repository tests because
Shiki is not a dependency of BloodScript.
