/**
 * BloodScript grammar for highlight.js v11+ (https://highlightjs.org).
 *
 * CommonJS:
 *   const hljs = require('highlight.js');
 *   hljs.registerLanguage('bloodscript', require('./editors/highlightjs/bloodscript.cjs'));
 *   hljs.highlight(code, { language: 'bloodscript' }); // alias: bs
 *
 * ESM:
 *   import hljs from 'highlight.js';
 *   import bloodscript from './editors/highlightjs/bloodscript.cjs';
 *   hljs.registerLanguage('bloodscript', bloodscript);
 *
 * Browser (plain script tag, after highlight.js):
 *   <script src="highlight.min.js"></script>
 *   <script src="editors/highlightjs/bloodscript.cjs"></script>
 *   <script>hljs.registerLanguage('bloodscript', globalThis.bloodscript);</script>
 *
 * The grammar has no dependency on highlight.js helpers, so it works with any
 * v11+ build (browser, CommonJS or ESM).
 */
'use strict';

function bloodscript(hljs) {
  var KEYWORDS = {
    keyword: 'if else while do for of switch case default break continue return throw try catch await import from as let const function async',
    type: 'number float string boolean void bytes Json Map Set Promise Event Element',
    literal: 'true false null',
    built_in: 'console Math JSON dom req res session parseInt parseFloat jsonString mapNew setNew nowMs dateText test assert assertEq fetch setTimeout setInterval clearTimeout clearInterval localStorageGet localStorageSet localStorageRemove sessionStorageGet sessionStorageSet sessionStorageRemove hashGet hashSet pathGet pushPath replacePath onHashChange onPopState sseOpen sseClose wsOpen wsSend wsClose route static listen render dbOpen dbExec dbQuery dbScript env fileRead fileWrite fileReadBytes fileWriteBytes bytesLen bytesAt bytesToText bytesFromText bytesBase64 hashPassword verifyPassword csrfToken csrfCheck jsonText jsonNumber jsonBool jsonLength jsonAt jsonField jsonHas jsonKeys jsonIsNull'
  };

  // Reserved words are matched by keywords, so never turn `if (` etc. into a function title.
  var NON_CALL_NAMES = '(?:if|else|while|do|for|of|switch|case|default|break|continue|return|throw|try|catch|await|import|from|as|let|const|function|async|number|float|string|boolean|void|bytes|Json|Map|Set|Promise|Event|Element|true|false|null)';
  var FUNCTION_CALL = new RegExp('\\b(?!' + NON_CALL_NAMES + '\\b)[A-Za-z_$][\\w$]*(?=\\s*\\()');

  var ESCAPE = { begin: /\\[\s\S]/, relevance: 0 };

  var STRING_DOUBLE = {
    scope: 'string',
    begin: /"/,
    end: /"/,
    illegal: /\n/,
    contains: [ESCAPE]
  };

  var STRING_SINGLE = {
    scope: 'string',
    begin: /'/,
    end: /'/,
    illegal: /\n/,
    contains: [ESCAPE]
  };

  var NUMBER = {
    scope: 'number',
    begin: /\b\d+(?:\.\d+)?\b/,
    relevance: 0
  };

  var SUBST = {
    scope: 'subst',
    begin: /\$\{/,
    end: /\}/,
    keywords: KEYWORDS,
    contains: []
  };

  var TEMPLATE_STRING = {
    scope: 'string',
    begin: /`/,
    end: /`/,
    contains: [
      ESCAPE,
      SUBST
    ]
  };

  SUBST.contains.push(
    TEMPLATE_STRING,
    STRING_DOUBLE,
    STRING_SINGLE,
    NUMBER
  );

  return {
    name: 'BloodScript',
    aliases: ['bs'],
    disableAutodetect: true,
    keywords: KEYWORDS,
    contains: [
      // Documentation comments first, so `///` and `/**` do not fall back to the plain rules.
      { scope: 'comment', begin: /\/\/\//, end: /$/, relevance: 0 },
      { scope: 'comment', begin: /\/\/(?!\/)/, end: /$/, relevance: 0 },
      { scope: 'comment', begin: /\/\*\*(?!\/)/, end: /\*\//, relevance: 0 },
      { scope: 'comment', begin: /\/\*/, end: /\*\//, relevance: 0 },
      TEMPLATE_STRING,
      STRING_DOUBLE,
      STRING_SINGLE,
      NUMBER,
      { scope: 'title.function', begin: FUNCTION_CALL, relevance: 0 },
      { scope: 'operator', begin: /\?\?|=>|==|!=|<=|>=|&&|\|\||\+\+|--|\+=|-=|\*=|\/=|%=|[+\-*/%=<>!?:.]/, relevance: 0 },
      { scope: 'punctuation', begin: /[{}()\[\];,]/, relevance: 0 }
    ]
  };
}

if (typeof module === 'object' && module.exports) {
  module.exports = bloodscript;
} else if (typeof define === 'function' && define.amd) {
  define(function () {
    return bloodscript;
  });
} else if (typeof globalThis !== 'undefined') {
  globalThis.bloodscript = bloodscript;
}
