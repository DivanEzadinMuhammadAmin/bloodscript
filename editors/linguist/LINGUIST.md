# GitHub Linguist submission kit

Status: **prepared, not submitted**. GitHub shows `bloodscript` code blocks and `.bloodscript`
files as plain text until a language entry is accepted into
[github-linguist/linguist](https://github.com/github-linguist/linguist).

## Should we submit now?

Not yet. Linguist's [contributing guide](https://github.com/github-linguist/linguist/blob/main/CONTRIBUTING.md)
requires strong real-world usage on public GitHub repositories before a new language is accepted:

- at least 2,000 files per extension indexed in the last year (excluding forks) for extensions
  expected to occur more than once per repository;
- a reasonable spread across unique `user/repo` pairs;
- links to GitHub code-search results in the PR, and the Linguist PR template filled in.

BloodScript is a brand-new alpha language, so it does not meet that bar yet. Gather real usage
first, then open the PR.

## Extension conflict: `.bs` is already taken

In `languages.yml` (checked 2026-12-25), `.bs` is already assigned to three languages:

- **Bikeshed** (spec source)
- **Bluespec BH**
- **BrighterScript**

Linguist will not accept `.bs` for BloodScript, and adding it would need disambiguation heuristics
plus two samples for every existing `.bs` language. The submission should therefore claim **only
`.bloodscript`** (currently unused in `languages.yml`). `.bs` stays a convenient alias in the VS
Code extension, Prism, highlight.js and this repository's own tooling.

## Proposed `languages.yml` entry

Insert alphabetically (after `Blade`, before `Bluespec`), omitting `language_id` because Linguist
asks contributors to let `script/update-ids` generate it:

```yaml
BloodScript:
  type: programming
  color: "#E5243F"
  extensions:
  - ".bloodscript"
  tm_scope: source.bloodscript
  ace_mode: text
```

## Grammar source

Linguist adds grammars with `script/add-grammar <grammar-repo-url>`. It expects a small dedicated
grammar repository at the URL root with an allowed license (MIT is allowed). This repository's
single grammar source is
[`editors/vscode/syntaxes/bloodscript.tmLanguage.json`](../vscode/syntaxes/bloodscript.tmLanguage.json);
when submitting, publish a standalone MIT-licensed grammar repository containing that file (for
example at `syntaxes/bloodscript.tmLanguage.json`, plus the `LICENSE`) and run:

```bash
script/add-grammar https://github.com/<owner>/<bloodscript-grammar-repo>
```

The grammar has not yet been run through Linguist's grammar compiler. It uses only common
TextMate regex features (alternation, word boundaries, lookahead, backreferences via the tokenizer)
and avoids lookbehind, so it should compile cleanly, but that must be confirmed in the Linguist
checkout.

## Samples

Two representative, MIT-licensed samples (written for this kit, not hello-world stubs) live in
[`samples/BloodScript/`](samples/BloodScript/):

- `word_stats.bloodscript` — doc comments, functions, optionals, arrays, `Map`/`Set`, callbacks,
  `switch`, `try`/`catch`, template strings, `console.log`. Type-checks with
  `bloodscript check`.
- `guestbook_server.bloodscript` — server-mode routes, SQLite calls, sessions, CSRF checks and
  template rendering. Passes server-mode compilation when a `views/index.html` template exists
  (the template is intentionally not included in the Linguist samples folder).

Copy both files into Linguist's `samples/BloodScript/` directory in the PR and state in the PR
that they are original samples released under the MIT license.

## PR checklist

1. Confirm the usage threshold with GitHub code search for `path:*.bloodscript` (exclude forks).
2. Publish the standalone grammar repository and run `script/add-grammar`.
3. Add the `languages.yml` entry above.
4. Copy `samples/BloodScript/*.bloodscript` into `samples/BloodScript/`.
5. Run `script/update-ids` and `bundle exec rake test`.
6. Open the PR using the Linguist template, link the code-search results, and state the sample
   license.

After acceptance, this repository can tag documentation code fences as ` ```bloodscript ` for
GitHub highlighting. Until then, use the Prism, highlight.js or Shiki grammars from
[`editors/README.md`](../README.md) for docs sites; GitHub will keep showing those fences (and
`.bs`/`.bloodscript` files) as plain text.
