import { CompileError, type Diagnostic, type Pos } from './diagnostics.ts';

export type TokenKind = 'ident' | 'number' | 'float' | 'string' | 'template' | 'punct' | 'eof';

export interface Token extends Pos {
  kind: TokenKind;
  value: string;
}

const PUNCT2 = new Set(['==', '!=', '<=', '>=', '&&', '||', '++', '--', '+=', '-=', '*=', '/=', '%=', '??', '=>']);
const PUNCT1 = new Set(['(', ')', '{', '}', '[', ']', ';', ',', '.', ':', '?', '+', '-', '*', '/', '%', '=', '<', '>', '!']);

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch);
}

function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

function isDigit(ch: string): boolean {
  return ch >= '0' && ch <= '9';
}

export function decodeEscape(ch: string): string | null {
  switch (ch) {
    case 'n': return '\n';
    case 'r': return '\r';
    case 't': return '\t';
    case '\\': return '\\';
    case '"': return '"';
    case "'": return "'";
    case '$': return '$';
    case '`': return '`';
    default: return null;
  }
}

export function lex(src: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let col = 1;
  const n = src.length;

  const fail = (pos: Pos, message: string): never => {
    const d: Diagnostic = { line: pos.line, col: pos.col, message };
    throw new CompileError([d]);
  };

  const advance = (): string => {
    const ch = src[i];
    i++;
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

    if (ch === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') advance();
      continue;
    }

    if (ch === '/' && src[i + 1] === '*') {
      const start: Pos = { line, col };
      advance();
      advance();
      let closed = false;
      while (i < n) {
        if (src[i] === '*' && src[i + 1] === '/') {
          advance();
          advance();
          closed = true;
          break;
        }
        advance();
      }
      if (!closed) fail(start, 'unterminated block comment');
      continue;
    }

    const start: Pos = { line, col };

    if (isIdentStart(ch)) {
      let value = '';
      while (i < n && isIdentPart(src[i])) value += advance();
      tokens.push({ kind: 'ident', value, line: start.line, col: start.col });
      continue;
    }

    if (isDigit(ch)) {
      let value = '';
      while (i < n && isDigit(src[i])) value += advance();
      if (src[i] === '.' && isDigit(src[i + 1] ?? '')) {
        value += advance();
        while (i < n && isDigit(src[i])) value += advance();
        tokens.push({ kind: 'float', value, line: start.line, col: start.col });
      } else {
        tokens.push({ kind: 'number', value, line: start.line, col: start.col });
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = advance();
      let value = '';
      let closed = false;
      while (i < n) {
        const c = src[i];
        if (c === '\n') break;
        if (c === quote) {
          advance();
          closed = true;
          break;
        }
        if (c === '\\') {
          advance();
          if (i >= n) break;
          const esc = advance();
          const decoded = decodeEscape(esc);
          if (decoded === null) fail({ line, col: col - 2 }, `unsupported escape sequence '\\${esc}'`);
          value += decoded;
        } else {
          value += advance();
        }
      }
      if (!closed) fail(start, 'unterminated string literal');
      tokens.push({ kind: 'string', value, line: start.line, col: start.col });
      continue;
    }

    if (ch === '`') {
      advance();
      let raw = '';
      let closed = false;
      while (i < n) {
        const c = src[i];
        if (c === '\\') {
          raw += advance();
          if (i < n) raw += advance();
          continue;
        }
        if (c === '`') {
          advance();
          closed = true;
          break;
        }
        raw += advance();
      }
      if (!closed) fail(start, 'unterminated template literal');
      tokens.push({ kind: 'template', value: raw, line: start.line, col: start.col });
      continue;
    }

    const two = src.slice(i, i + 2);
    if (PUNCT2.has(two)) {
      advance();
      advance();
      tokens.push({ kind: 'punct', value: two, line: start.line, col: start.col });
      continue;
    }

    if (PUNCT1.has(ch)) {
      advance();
      tokens.push({ kind: 'punct', value: ch, line: start.line, col: start.col });
      continue;
    }

    fail(start, `unexpected character '${ch}'`);
  }

  tokens.push({ kind: 'eof', value: '', line, col });
  return tokens;
}
