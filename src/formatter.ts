// BloodScript source formatter (token-based, comment-preserving, deterministic, idempotent).
// Canonical style: 4-space indentation, one statement per line, semicolons kept as written,
// spaces around binary operators, no space before , ; : ) ] . and one space after , ; :.
// Newlines are whitespace in BloodScript, so formatting only normalizes whitespace/comments.
import { CompileError, type Diagnostic, type Pos } from './diagnostics.ts';

export interface FmtToken extends Pos {
  kind: 'ident' | 'number' | 'float' | 'string' | 'template' | 'punct' | 'lineComment' | 'blockComment';
  /** Exact source text of the token (including quotes for strings, markers for comments). */
  raw: string;
}

const PUNCT2 = ['==', '!=', '<=', '>=', '&&', '||', '++', '--', '+=', '-=', '*=', '/=', '%=', '??', '=>'];
const PUNCT1 = '(){}[];,:?+-*/%=<>!.';

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch);
}

function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

/** Tokenizes source preserving every comment and the raw text of literals. */
export function scanForFormatter(src: string): FmtToken[] {
  const tokens: FmtToken[] = [];
  let i = 0;
  let line = 1;
  let col = 1;
  const n = src.length;
  const fail = (pos: Pos, message: string): never => {
    const d: Diagnostic = { line: pos.line, col: pos.col, message };
    throw new CompileError([d]);
  };
  const advance = (): string => {
    const ch = src[i++];
    if (ch === '\n') {
      line++;
      col = 1;
    } else {
      col++;
    }
    return ch;
  };

  while (i < n) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      advance();
      continue;
    }
    const start: Pos = { line, col };
    if (ch === '/' && src[i + 1] === '/') {
      let raw = '';
      while (i < n && src[i] !== '\n') raw += advance();
      tokens.push({ kind: 'lineComment', raw, line: start.line, col: start.col });
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      let raw = '';
      raw += advance();
      raw += advance();
      let closed = false;
      while (i < n) {
        if (src[i] === '*' && src[i + 1] === '/') {
          raw += advance();
          raw += advance();
          closed = true;
          break;
        }
        raw += advance();
      }
      if (!closed) fail(start, 'unterminated block comment');
      tokens.push({ kind: 'blockComment', raw, line: start.line, col: start.col });
      continue;
    }
    if (isIdentStart(ch)) {
      let raw = '';
      while (i < n && isIdentPart(src[i])) raw += advance();
      tokens.push({ kind: 'ident', raw, line: start.line, col: start.col });
      continue;
    }
    if (isDigit(ch)) {
      let raw = '';
      while (i < n && isDigit(src[i])) raw += advance();
      if (src[i] === '.' && isDigit(src[i + 1] ?? '')) {
        raw += advance();
        while (i < n && isDigit(src[i])) raw += advance();
        tokens.push({ kind: 'float', raw, line: start.line, col: start.col });
      } else {
        tokens.push({ kind: 'number', raw, line: start.line, col: start.col });
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = advance();
      let raw = quote;
      let closed = false;
      while (i < n) {
        const c = src[i];
        if (c === '\n') break;
        if (c === quote) {
          raw += advance();
          closed = true;
          break;
        }
        if (c === '\\') {
          raw += advance();
          if (i < n) raw += advance();
        } else {
          raw += advance();
        }
      }
      if (!closed) fail(start, 'unterminated string literal');
      tokens.push({ kind: 'string', raw, line: start.line, col: start.col });
      continue;
    }
    if (ch === '`') {
      let raw = advance();
      let closed = false;
      while (i < n) {
        const c = src[i];
        if (c === '\\') {
          raw += advance();
          if (i < n) raw += advance();
          continue;
        }
        if (c === '`') {
          raw += advance();
          closed = true;
          break;
        }
        raw += advance();
      }
      if (!closed) fail(start, 'unterminated template literal');
      tokens.push({ kind: 'template', raw, line: start.line, col: start.col });
      continue;
    }
    const two = src.slice(i, i + 2);
    if (PUNCT2.includes(two)) {
      advance();
      advance();
      tokens.push({ kind: 'punct', raw: two, line: start.line, col: start.col });
      continue;
    }
    if (PUNCT1.includes(ch)) {
      tokens.push({ kind: 'punct', raw: advance(), line: start.line, col: start.col });
      continue;
    }
    fail(start, `unexpected character '${ch}'`);
  }
  return tokens;
}

const CONTROL_BEFORE_PAREN = new Set(['if', 'while', 'for', 'switch', 'catch', 'return', 'throw']);
const STMT_START = new Set(['let', 'const', 'function', 'if', 'while', 'for', 'do', 'switch', 'try', 'return', 'break', 'continue', 'throw', 'import', 'case', 'default']);
const BINARY_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '==', '!=', '<=', '>=', '<', '>', '+', '-', '*', '/', '%', '&&', '||', '??', '=>']);
const OBJECT_STARTERS = new Set(['=', '(', '[', ',', ':', 'import', 'return', '=>', '+', '-', '*', '/', '%', '==', '!=', '<', '<=', '>', '>=', '&&', '||', '??', '!']);
const NO_SPACE_AFTER = new Set(['(', '[', '.']);
const NO_SPACE_BEFORE = new Set([',', ';', ':', ')', ']', '.']);
const OPTIONAL_NEXT = new Set(['[', ')', ']', ',', ';', '=', ':', '{', '}', '>', '=>', '?']);
const IDENT_LIKE = new Set(['ident', 'number', 'float', 'string', 'template']);
const TYPE_GENERICS = new Set(['Map', 'Set', 'Promise']);
const ALWAYS_UNARY = new Set(['!']);

interface Roles {
  isTernaryQ: boolean[];
  isPrefixOp: boolean[];
  isGenericOpen: boolean[];
  isGenericClose: boolean[];
  braceKind: ('block' | 'inline')[];
  parenFor: boolean[];
}

function computeRoles(tokens: FmtToken[]): Roles {
  const n = tokens.length;
  const sigIdx: number[] = [];
  for (let i = 0; i < n; i++) {
    const k = tokens[i].kind;
    if (k !== 'lineComment' && k !== 'blockComment') sigIdx.push(i);
  }
  const prevSig = new Map<number, number>();
  const nextSig = new Map<number, number>();
  for (let j = 0; j < sigIdx.length; j++) {
    if (j > 0) prevSig.set(sigIdx[j], sigIdx[j - 1]);
    if (j + 1 < sigIdx.length) nextSig.set(sigIdx[j], sigIdx[j + 1]);
  }
  const roles: Roles = {
    isTernaryQ: new Array(n).fill(false),
    isPrefixOp: new Array(n).fill(false),
    isGenericOpen: new Array(n).fill(false),
    isGenericClose: new Array(n).fill(false),
    braceKind: new Array(n).fill('block'),
    parenFor: new Array(n).fill(false),
  };
  const isValueEnd = (t: FmtToken | undefined): boolean => {
    if (!t) return false;
    if (IDENT_LIKE.has(t.kind)) {
      // keywords cannot end an expression operand
      if (t.kind === 'ident' && (CONTROL_BEFORE_PAREN.has(t.raw) || t.raw === 'let' || t.raw === 'const' || t.raw === 'case' || t.raw === 'default' || t.raw === 'return')) return false;
      return true;
    }
    return t.kind === 'punct' && (t.raw === ')' || t.raw === ']' || t.raw === '}' || t.raw === '++' || t.raw === '--');
  };
  let angleDepth = 0;
  let prev: FmtToken | undefined;
  let prevPrev: FmtToken | undefined;
  for (const i of sigIdx) {
    const t = tokens[i];
    const p = prevSig.has(i) ? tokens[prevSig.get(i) as number] : undefined;
    const nx = nextSig.has(i) ? tokens[nextSig.get(i) as number] : undefined;
    if (t.kind === 'punct') {
      if (t.raw === '?') {
        const nextOk = !nx || (nx.kind === 'punct' && OPTIONAL_NEXT.has(nx.raw));
        const prevOk = !!p && ((p.kind === 'ident' && !CONTROL_BEFORE_PAREN.has(p.raw)) || (p.kind === 'punct' && (p.raw === ')' || p.raw === ']' || p.raw === '>')));
        roles.isTernaryQ[i] = !(nextOk && prevOk);
      }
      if (t.raw === '(') {
        roles.parenFor[i] = !!p && p.kind === 'ident' && p.raw === 'for';
      }
      if (t.raw === '{') {
        let inline = false;
        if (p) {
          if (p.kind === 'punct') {
            if (p.raw === '?') inline = roles.isTernaryQ[prevSig.get(i) as number];
            else inline = OBJECT_STARTERS.has(p.raw);
          } else if (p.kind === 'ident') {
            if (p.raw === 'import' || p.raw === 'return') inline = true;
            else if (p.raw === 'try' || p.raw === 'else' || p.raw === 'do' || p.raw === 'catch') inline = false;
          }
        }
        roles.braceKind[i] = inline ? 'inline' : 'block';
      }
      if (t.raw === '<') {
        const prevIdentGeneric = !!p && p.kind === 'ident' && TYPE_GENERICS.has(p.raw);
        const inside = angleDepth > 0 && !!p && (IDENT_LIKE.has(p.kind) || (p.kind === 'punct' && (p.raw === '>' || p.raw === ']' || p.raw === ')' || p.raw === '?')));
        if (prevIdentGeneric || inside) {
          roles.isGenericOpen[i] = true;
          angleDepth++;
        }
      } else if (t.raw === '>') {
        if (angleDepth > 0) {
          roles.isGenericClose[i] = true;
          angleDepth--;
        }
      }
      // prefix vs binary + - ++ --
      if (t.raw === '+' || t.raw === '-' || t.raw === '++' || t.raw === '--') {
        const prefix = !isValueEnd(p);
        // `)` / `]` / `}` already value ends; identifier value ends too (handled); keywords return unary
        roles.isPrefixOp[i] = prefix;
      } else if (ALWAYS_UNARY.has(t.raw)) {
        roles.isPrefixOp[i] = true;
      }
    }
    prevPrev = prev;
    prev = t;
  }
  return roles;
}

export function formatSource(src: string): string {
  const tokens = scanForFormatter(src);
  const roles = computeRoles(tokens);
  const n = tokens.length;
  // next/prev significant indices (ignoring comments)
  const nextSig: number[] = new Array(n).fill(-1);
  const prevSig: number[] = new Array(n).fill(-1);
  {
    let last = -1;
    for (let i = 0; i < n; i++) {
      if (tokens[i].kind === 'lineComment' || tokens[i].kind === 'blockComment') continue;
      if (last >= 0) {
        nextSig[last] = i;
        prevSig[i] = last;
      }
      last = i;
    }
  }

  const lines: string[] = [];
  let cur = '';
  let indent = 0;
  let pendingBreak = false;
  let lastOrigLine = 0;
  const parenStack: boolean[] = []; // true = for-header
  const braceStack: ('block' | 'inline')[] = [];
  // Ternary ? pending count per delimiter frame (so `c ? { a: 1 } : b` classifies the object colon as normal).
  const ternaryFrames: number[] = [0];
  const out: string[] = [];

  const flushLine = (): void => {
    if (cur !== '') {
      out.push(cur.replace(/[ \t]+$/, ''));
      cur = '';
    }
  };
  const newline = (): void => {
    flushLine();
  };
  const ensureIndent = (): void => {
    if (cur === '') cur = '    '.repeat(Math.max(0, indent));
  };
  const append = (text: string): void => {
    ensureIndent();
    cur += text;
  };
  const space = (): void => {
    if (cur !== '' && !cur.endsWith(' ') && !cur.endsWith('\t')) cur += ' ';
  };
  const endsWithChar = (ch: string): boolean => cur.trimEnd().endsWith(ch);

  const maybeBlankLine = (origLine: number): void => {
    if (cur !== '' || out.length === 0) return;
    if (lastOrigLine > 0 && origLine - lastOrigLine >= 2) {
      if (out[out.length - 1] !== '') out.push('');
    }
  };

  let prevTok: FmtToken | undefined;
  let prevIdx = -1;
  let prevWasBlockClose = false;

  const emitBlockComment = (raw: string): void => {
    const parts = raw.split('\n');
    if (parts.length === 1) {
      append(raw);
      return;
    }
    append(parts[0]);
    for (let k = 1; k < parts.length; k++) {
      newline();
      const lineText = parts[k].trim();
      if (lineText.startsWith('*')) append(' ' + lineText);
      else append(lineText);
    }
  };

  for (let i = 0; i < n; i++) {
    const t = tokens[i];
    const isComment = t.kind === 'lineComment' || t.kind === 'blockComment';

    if (isComment) {
      const sameLine = prevTok !== undefined && t.line === prevTok.line;
      if (t.kind === 'lineComment') {
        if (sameLine) {
          pendingBreak = false;
          space();
          append(t.raw.trimEnd());
          newline();
        } else {
          if (pendingBreak) {
            newline();
            pendingBreak = false;
            maybeBlankLine(t.line);
          } else if (cur !== '') {
            newline();
            maybeBlankLine(t.line);
          } else {
            maybeBlankLine(t.line);
          }
          append(t.raw.trimEnd());
          newline();
        }
        lastOrigLine = t.line;
        prevTok = t;
        prevWasBlockClose = false;
        continue;
      }
      // block comment
      if (sameLine) {
        space();
        emitBlockComment(t.raw);
        lastOrigLine = t.line + t.raw.split('\n').length - 1;
      } else {
        if (pendingBreak) {
          newline();
          pendingBreak = false;
        } else if (cur !== '') {
          newline();
        }
        maybeBlankLine(t.line);
        emitBlockComment(t.raw);
        // If the comment occupies its own line(s) and the next token is on a later line, break after it.
        const nextTok = i + 1 < n ? tokens[i + 1] : undefined;
        const endLine = t.line + t.raw.split('\n').length - 1;
        if (!nextTok || nextTok.line > endLine) {
          newline();
        } else {
          space();
        }
        lastOrigLine = endLine;
      }
      prevTok = t;
      prevWasBlockClose = false;
      continue;
    }

    // Apply pending line breaks before significant tokens; keep same-line trailing comments attached.
    if (pendingBreak) {
      newline();
      pendingBreak = false;
      maybeBlankLine(t.line);
    } else if (cur === '') {
      maybeBlankLine(t.line);
    }

    const p = prevIdx >= 0 ? tokens[prevIdx] : undefined;
    const pIsBlockClose = prevWasBlockClose;
    prevWasBlockClose = false;

    // Statement start on the same line without a semicolon: break before it.
    if (!pIsBlockClose && cur !== '' && t.kind === 'ident' && STMT_START.has(t.raw) && p) {
      const keepTogether = (t.raw === 'function' && p.kind === 'ident' && p.raw === 'async') || (t.raw === 'if' && p.kind === 'ident' && p.raw === 'else');
      const prevIsContinuation =
        p.kind === 'punct'
          ? ['(', '[', ',', ':', '=', '=>', '?', '+', '-', '*', '/', '%', '&&', '||', '??', '==', '!=', '<', '<=', '>', '>=', '+=', '-=', '*=', '/=', '%='].includes(p.raw) || (p.raw === '?' && prevIdx >= 0 && !roles.isTernaryQ[prevIdx])
          : p.kind === 'ident' && ['async', 'else'].includes(p.raw);
      const inForHeader = parenStack.length > 0 && parenStack[parenStack.length - 1];
      if (!keepTogether && !prevIsContinuation && !(inForHeader && (t.raw === 'let' || t.raw === 'const'))) newline();
    }

    if (t.kind === 'punct') {
      const nx = nextSig[i] >= 0 ? tokens[nextSig[i]] : undefined;
      const roleQ = roles.isTernaryQ[i];
      const genericOpen = roles.isGenericOpen[i];
      const genericClose = roles.isGenericClose[i];
      const prefix = roles.isPrefixOp[i];

      if (t.raw === '{') {
        const kind = roles.braceKind[i];
        ternaryFrames.push(0);
        if (kind === 'block') {
          if (cur !== '') space();
          append('{');
          braceStack.push('block');
          if (nx && nx.kind === 'punct' && nx.raw === '}') {
            // empty block: emit `{}` when next token arrives
          } else {
            indent++;
            pendingBreak = true;
          }
        } else {
          if (cur !== '' && !NO_SPACE_AFTER.has(p && p.kind === 'punct' ? p.raw : '')) space();
          append('{');
          braceStack.push('inline');
          if (nx && !(nx.kind === 'punct' && nx.raw === '}')) space();
        }
        prevTok = t;
        prevIdx = i;
        lastOrigLine = t.line;
        continue;
      }
      if (t.raw === '}') {
        const kind = braceStack.pop() ?? 'block';
        ternaryFrames.pop();
        if (kind === 'block') {
          if (endsWithChar('{')) {
            append('}');
          } else {
            indent = Math.max(0, indent - 1);
            if (cur.trim() !== '') newline();
            append('}');
          }
          // decide whether next token stays on the same line
          const nextVal = nx ? nx.raw : '';
          const sameLineNext = ['else', 'catch', 'while', ')', ',', ']', ';', '.'].includes(nextVal);
          const trailingComment = i + 1 < n && (tokens[i + 1].kind === 'lineComment' || tokens[i + 1].kind === 'blockComment') && tokens[i + 1].line === t.line;
          if (!sameLineNext && !trailingComment) newline();
          else prevWasBlockClose = true;
        } else {
          if (!endsWithChar('{')) space();
          append('}');
        }
        prevTok = t;
        prevIdx = i;
        lastOrigLine = t.line;
        continue;
      }
      if (t.raw === '(') {
        const isFor = roles.parenFor[i];
        parenStack.push(isFor);
        ternaryFrames.push(0);
        if (cur !== '' && p) {
          if (p.kind === 'ident' && CONTROL_BEFORE_PAREN.has(p.raw)) space();
          else if (p.kind === 'ident' || p.kind === 'number' || p.kind === 'float' || (p.kind === 'punct' && (p.raw === ')' || p.raw === ']'))) {
            // call / declaration: no space
          } else if (!(p.kind === 'punct' && ['(', '[', '.', '!', '?'].includes(p.raw))) {
            space();
          }
        }
        append('(');
        prevTok = t;
        prevIdx = i;
        lastOrigLine = t.line;
        continue;
      }
      if (t.raw === ')') {
        parenStack.pop();
        ternaryFrames.pop();
        append(')');
        prevTok = t;
        prevIdx = i;
        lastOrigLine = t.line;
        continue;
      }
      if (t.raw === '[') {
        ternaryFrames.push(0);
        if (cur !== '' && p) {
          const tight = p.kind === 'ident' || p.kind === 'number' || p.kind === 'float' || (p.kind === 'punct' && (p.raw === ')' || p.raw === ']' || p.raw === '?' || p.raw === '>' || p.raw === '['));
          if (!tight && !NO_SPACE_AFTER.has(p.kind === 'punct' ? p.raw : '') && !(p.kind === 'punct' && p.raw === '!')) space();
        }
        append('[');
        prevTok = t;
        prevIdx = i;
        lastOrigLine = t.line;
        continue;
      }
      if (t.raw === ']') {
        ternaryFrames.pop();
        append(']');
        prevTok = t;
        prevIdx = i;
        lastOrigLine = t.line;
        continue;
      }
      if (t.raw === ',') {
        append(',');
        space();
        prevTok = t;
        prevIdx = i;
        lastOrigLine = t.line;
        continue;
      }
      if (t.raw === ';') {
        append(';');
        const inForHeader = parenStack.length > 0 && parenStack[parenStack.length - 1];
        if (inForHeader) space();
        else pendingBreak = true;
        prevTok = t;
        prevIdx = i;
        lastOrigLine = t.line;
        continue;
      }
      if (t.raw === ':') {
        const isTernaryColon = (ternaryFrames[ternaryFrames.length - 1] ?? 0) > 0;
        if (isTernaryColon) {
          ternaryFrames[ternaryFrames.length - 1]--;
          space();
          append(':');
          space();
        } else {
          append(':');
          space();
        }
        prevTok = t;
        prevIdx = i;
        lastOrigLine = t.line;
        continue;
      }
      if (t.raw === '.') {
        append('.');
        prevTok = t;
        prevIdx = i;
        lastOrigLine = t.line;
        continue;
      }
      if (t.raw === '?') {
        if (roleQ) {
          ternaryFrames[ternaryFrames.length - 1] = (ternaryFrames[ternaryFrames.length - 1] ?? 0) + 1;
          space();
          append('?');
          space();
        } else {
          append('?');
        }
        prevTok = t;
        prevIdx = i;
        lastOrigLine = t.line;
        continue;
      }
      if (t.raw === '<' || t.raw === '>') {
        if (genericOpen) {
          append('<');
        } else if (genericClose) {
          append('>');
        } else {
          space();
          append(t.raw);
          space();
        }
        prevTok = t;
        prevIdx = i;
        lastOrigLine = t.line;
        continue;
      }
      if (t.raw === '++' || t.raw === '--') {
        if (prefix) {
          append(t.raw);
        } else {
          append(t.raw);
        }
        prevTok = t;
        prevIdx = i;
        lastOrigLine = t.line;
        continue;
      }
      if (t.raw === '!' || ((t.raw === '-' || t.raw === '+') && prefix)) {
        if (cur !== '' && p) {
          const beforeOk = p.kind === 'punct' && ['(', '[', '{', ',', ';', ':', '?', '=', '=>', '+', '-', '*', '/', '%', '&&', '||', '??', '==', '!=', '<', '>', '<=', '>=', '!'].includes(p.raw)
            || (p.kind === 'ident' && ['return', 'throw', 'case', 'in', 'else'].includes(p.raw));
          if (!beforeOk && p.kind !== 'ident') space();
          else if (p.kind === 'ident' && !['return', 'throw', 'case'].includes(p.raw) && p.raw !== 'let' && p.raw !== 'const') space();
        }
        append(t.raw);
        prevTok = t;
        prevIdx = i;
        lastOrigLine = t.line;
        continue;
      }
      if (BINARY_OPS.has(t.raw)) {
        space();
        append(t.raw);
        space();
        prevTok = t;
        prevIdx = i;
        lastOrigLine = t.line;
        continue;
      }
      // other punctuation (none left except maybe stray)
      if (cur !== '' && !NO_SPACE_AFTER.has(p && p.kind === 'punct' ? p.raw : '')) space();
      append(t.raw);
      prevTok = t;
      prevIdx = i;
      lastOrigLine = t.line;
      continue;
    }

    // Words / literals (ident, number, float, string, template)
    let needSpace = false;
    if (cur !== '' && p) {
      const pVal = p.raw;
      const pPunct = p.kind === 'punct';
      if (pPunct && (NO_SPACE_AFTER.has(pVal) || (pVal === '?' && !(prevIdx >= 0 && roles.isTernaryQ[prevIdx])) || (pVal === '<' && prevIdx >= 0 && roles.isGenericOpen[prevIdx]))) {
        needSpace = false;
      } else if (pPunct && pVal === ':') {
        needSpace = false; // colon handler already added a space
      } else if (pPunct && pVal === ',') {
        needSpace = false; // comma handler already added a space
      } else if (pPunct && (pVal === '+' || pVal === '-') && prevIdx >= 0 && roles.isPrefixOp[prevIdx]) {
        needSpace = false;
      } else if (pPunct && pVal === '!' ) {
        needSpace = false;
      } else if (pPunct && (pVal === '++' || pVal === '--')) {
        needSpace = false;
      } else if (pPunct && pVal === '(') {
        needSpace = false;
      } else if (pPunct && pVal === '[') {
        needSpace = false;
      } else if (pPunct && pVal === '{') {
        needSpace = false; // inline brace already appended following space when needed
      } else if (p.kind === 'ident' && pVal === 'else') {
        needSpace = true;
      } else if (pIsBlockClose) {
        needSpace = true;
      } else {
        needSpace = true;
      }
      // `{` inline opening followed by space already: cur ends with ' ' -> space() no-op
    }
    if (needSpace) space();
    append(t.raw);
    prevTok = t;
    prevIdx = i;
    lastOrigLine = t.line;

    // Block comment? no. After `}` handled. Nothing else.
  }
  if (cur.trim() !== '' || out.length === 0) flushLine();
  // Trim trailing blank lines, ensure single trailing newline.
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.join('\n') + '\n';
}
