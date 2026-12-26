/**
 * BloodScript grammar for Prism.js (https://prismjs.com).
 *
 * Browser usage (after prism.js / prism-core.js):
 *   <script src="prism.js"></script>
 *   <script src="editors/prism/bloodscript.js"></script>
 *   <pre><code class="language-bloodscript">...</code></pre>
 *   <pre><code class="language-bs">...</code></pre>   (alias)
 *
 * Node / bundler usage:
 *   globalThis.Prism = require('prismjs');
 *   await import('./editors/prism/bloodscript.js');
 *
 * The file has no imports or exports: it registers itself on the global `Prism`
 * object, which keeps it usable as a plain browser script and as an ES module.
 */
(function (Prism) {
  'use strict';

  if (!Prism || !Prism.languages) {
    throw new Error('BloodScript Prism grammar: load Prism before this file');
  }

  var KEYWORDS = /\b(?:if|else|while|do|for|of|switch|case|default|break|continue|return|throw|try|catch|await|import|from|as|let|const|function|async)\b/;
  var TYPES = /\b(?:number|float|string|boolean|void|bytes|Json|Map|Set|Promise|Event|Element)\b/;
  var BUILTINS = /\b(?:console|Math|JSON|dom|req|res|session|parseInt|parseFloat|jsonString|json[A-Z][A-Za-z]*|mapNew|setNew|nowMs|dateText|test|assert|assertEq|fetch|setTimeout|setInterval|clearTimeout|clearInterval|localStorageGet|localStorageSet|localStorageRemove|sessionStorageGet|sessionStorageSet|sessionStorageRemove|hashGet|hashSet|pathGet|pushPath|replacePath|onHashChange|onPopState|sseOpen|sseClose|wsOpen|wsSend|wsClose|route|static|listen|render|dbOpen|dbExec|dbQuery|dbScript|env|fileRead|fileWrite|fileReadBytes|fileWriteBytes|bytesLen|bytesAt|bytesToText|bytesFromText|bytesBase64|hashPassword|verifyPassword|csrfToken|csrfCheck)\b/;

  var grammar = {
    comment: [
      { pattern: /(^|[^\\])\/\/\/.*/, lookbehind: true, greedy: true, alias: 'doc-comment' },
      { pattern: /(^|[^\\])\/\/.*/, lookbehind: true, greedy: true },
      { pattern: /\/\*\*(?!\/)[\s\S]*?\*\//, greedy: true, alias: 'doc-comment' },
      { pattern: /\/\*[\s\S]*?\*\//, greedy: true }
    ],
    'template-string': {
      pattern: /`(?:\\[\s\S]|\$\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}|(?!\$\{)[^\\`])*`/,
      greedy: true,
      inside: {
        interpolation: {
          pattern: /\$\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}/,
          inside: {
            'interpolation-punctuation': {
              pattern: /^\$\{|\}$/,
              alias: 'punctuation'
            },
            rest: null
          }
        },
        'template-punctuation': {
          pattern: /^`|`$/,
          alias: 'string'
        },
        escape: /\\./
      }
    },
    string: [
      { pattern: /"(?:\\[\s\S]|[^\\"\n])*"/, greedy: true },
      { pattern: /'(?:\\[\s\S]|[^\\'\n])*'/, greedy: true }
    ],
    number: /\b\d+(?:\.\d+)?\b/,
    keyword: KEYWORDS,
    type: TYPES,
    builtin: BUILTINS,
    boolean: /\b(?:true|false|null)\b/,
    function: {
      pattern: /\b[A-Za-z_$][\w$]*(?=\s*\()/,
      greedy: true
    },
    operator: /(?:\?\?|=>|==|!=|<=|>=|&&|\|\||\+\+|--|\+=|-=|\*=|\/=|%=|[+\-*/%=<>!?:.])/,
    punctuation: /[{}()\[\];,]/
  };

  // Tokenize the inside of `${...}` with the whole BloodScript grammar (Prism's
  // special `rest` property appends the referenced grammar to an `inside` object).
  grammar['template-string'].inside.interpolation.inside.rest = grammar;

  Prism.languages.bloodscript = grammar;
  Prism.languages.bs = grammar;
})(typeof globalThis !== 'undefined' ? globalThis.Prism : undefined);
