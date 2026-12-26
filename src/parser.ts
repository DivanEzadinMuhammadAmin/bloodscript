import { lex, decodeEscape, type Token } from './lexer.ts';
import { CompileError, type Diagnostic, type Pos } from './diagnostics.ts';
import type {
  ArrowParam,
  AssignOp,
  Expr,
  ForInit,
  ObjectLitField,
  ParamNode,
  PrimName,
  Program,
  Stmt,
  SwitchCase,
  TypeFieldNode,
  TypeNode,
} from './ast.ts';

const KEYWORDS = new Set([
  'let', 'const', 'function', 'return', 'if', 'else', 'while', 'for', 'of',
  'break', 'continue', 'true', 'false', 'async', 'await', 'import',
  'switch', 'case', 'default', 'do', 'try', 'catch', 'throw',
]);
const RESERVED = new Set([...KEYWORDS, 'null']);
const PRIMS = new Set(['number', 'float', 'string', 'boolean', 'void', 'bytes']);
const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=']);
const STATEMENT_KEYWORDS = new Set(['let', 'const', 'if', 'while', 'for', 'return', 'break', 'continue', 'function', 'switch', 'do', 'try', 'throw', 'case', 'default']);

export function parse(src: string): Program {
  return new Parser(lex(src)).parseProgram();
}

export function parseExpressionSource(src: string): Expr {
  const p = new Parser(lex(src));
  const e = p.parseExpression();
  if (p.peek().kind !== 'eof') p.fail(p.peek(), `unexpected ${describeToken(p.peek())} in template expression`);
  return e;
}

function describeToken(tok: Token): string {
  if (tok.kind === 'eof') return 'end of file';
  if (tok.kind === 'string') return 'string literal';
  if (tok.kind === 'template') return 'template literal';
  if (tok.kind === 'number' || tok.kind === 'float') return `number '${tok.value}'`;
  return `'${tok.value}'`;
}

class Parser {
  tokens: Token[];
  pos = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  peek(offset = 0): Token {
    const i = Math.min(this.pos + offset, this.tokens.length - 1);
    return this.tokens[i];
  }

  next(): Token {
    const tok = this.peek();
    if (this.pos < this.tokens.length - 1) this.pos++;
    return tok;
  }

  fail(pos: Pos, message: string): never {
    const d: Diagnostic = { line: pos.line, col: pos.col, message };
    throw new CompileError([d]);
  }

  atPunct(value: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === 'punct' && t.value === value;
  }

  atKw(value: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === 'ident' && t.value === value;
  }

  eatPunct(value: string): boolean {
    if (this.atPunct(value)) {
      this.next();
      return true;
    }
    return false;
  }

  expectPunct(value: string): Token {
    if (!this.atPunct(value)) {
      this.fail(this.peek(), `expected '${value}' but found ${describeToken(this.peek())}`);
    }
    return this.next();
  }

  expectIdent(what = 'identifier'): Token {
    const t = this.peek();
    if (t.kind !== 'ident') {
      this.fail(t, `expected ${what} but found ${describeToken(t)}`);
    }
    if (RESERVED.has(t.value)) {
      this.fail(t, `expected ${what} but found keyword '${t.value}'`);
    }
    return this.next();
  }

  eatSemis(): void {
    while (this.eatPunct(';')) {
      // skip
    }
  }

  parseProgram(): Program {
    const body: Stmt[] = [];
    while (this.peek().kind !== 'eof') {
      if (this.eatPunct(';')) continue;
      if (this.atKw('async') && this.atKw('function', 1)) {
        this.next(); // 'async'
        body.push(this.parseFunction(true));
      } else if (this.atKw('function')) {
        body.push(this.parseFunction(false));
      } else {
        body.push(this.parseStatement());
      }
    }
    return { body };
  }

  parseFunction(isAsync = false): Stmt {
    const start = this.next(); // 'function'
    const nameTok = this.expectIdent('function name');
    if (RESERVED.has(nameTok.value) || nameTok.value === 'console') {
      this.fail(nameTok, `'${nameTok.value}' cannot be used as a function name`);
    }
    this.expectPunct('(');
    const params: ParamNode[] = [];
    if (!this.atPunct(')')) {
      for (;;) {
        const pn = this.expectIdent('parameter name');
        this.expectPunct(':');
        const typeNode = this.parseTypeNode();
        params.push({ name: pn.value, typeNode, line: pn.line, col: pn.col });
        if (this.eatPunct(',')) {
          if (this.atPunct(')')) break;
          continue;
        }
        break;
      }
    }
    this.expectPunct(')');
    let returnType: TypeNode | undefined;
    if (this.eatPunct(':')) returnType = this.parseTypeNode();
    if (!this.atPunct('{')) {
      this.fail(this.peek(), `expected '{' to start function body but found ${describeToken(this.peek())}`);
    }
    const { body } = this.parseBlock();
    return { kind: 'func', name: nameTok.value, params, returnType, body, async: isAsync, line: start.line, col: start.col };
  }

  parseTypeNode(): TypeNode {
    const t = this.peek();
    let node: TypeNode;
    if (t.kind === 'ident' && t.value === 'Promise' && this.atPunct('<', 1)) {
      this.next();
      this.expectPunct('<');
      const elem = this.parseTypeNode();
      this.expectPunct('>');
      node = { kind: 'promise', elem, line: t.line, col: t.col };
    } else if (t.kind === 'ident' && t.value === 'Map' && this.atPunct('<', 1)) {
      this.next();
      this.expectPunct('<');
      const key = this.parseTypeNode();
      this.expectPunct(',');
      const value = this.parseTypeNode();
      this.expectPunct('>');
      node = { kind: 'map', key, value, line: t.line, col: t.col };
    } else if (t.kind === 'ident' && t.value === 'Set' && this.atPunct('<', 1)) {
      this.next();
      this.expectPunct('<');
      const elem = this.parseTypeNode();
      this.expectPunct('>');
      node = { kind: 'set', elem, line: t.line, col: t.col };
    } else if (this.atPunct('(')) {
      // Function type: (number, string) => boolean  or  (a: number, b: string) => boolean
      const open = this.next();
      const params: TypeNode[] = [];
      if (!this.atPunct(')')) {
        for (;;) {
          // named parameter: ident ':' type
          if (this.peek().kind === 'ident' && this.atPunct(':', 1)) {
            this.next();
            this.next();
            params.push(this.parseTypeNode());
          } else {
            params.push(this.parseTypeNode());
          }
          if (this.eatPunct(',')) {
            if (this.atPunct(')')) break;
            continue;
          }
          break;
        }
      }
      this.expectPunct(')');
      if (!this.atPunct('=>')) this.fail(this.peek(), "expected '=>' in function type (for example (x: number) => number)");
      this.next();
      const ret = this.parseTypeNode();
      node = { kind: 'function', params, ret, line: open.line, col: open.col };
    } else if (t.kind === 'ident' && t.value === 'Event') {
      this.next();
      node = { kind: 'event', line: t.line, col: t.col };
    } else if (t.kind === 'ident' && t.value === 'Element') {
      this.next();
      node = { kind: 'element', line: t.line, col: t.col };
    } else if (t.kind === 'ident' && t.value === 'Json') {
      this.next();
      node = { kind: 'json', line: t.line, col: t.col };
    } else if (t.kind === 'ident') {
      if (!PRIMS.has(t.value)) {
        this.fail(t, `unknown type '${t.value}' (expected number, float, string, boolean, void, bytes, Promise<T>, Event, Element, Json, T[], or { field: type })`);
      }
      this.next();
      node = { kind: 'prim', name: t.value as PrimName, line: t.line, col: t.col };
    } else if (this.atPunct('{')) {
      const open = this.next();
      const fields: TypeFieldNode[] = [];
      if (this.atPunct('}')) this.fail(open, 'empty object types are not supported in BloodScript v0.1');
      for (;;) {
        const fn = this.peek();
        if (fn.kind !== 'ident') this.fail(fn, `expected field name in object type but found ${describeToken(fn)}`);
        this.next();
        this.expectPunct(':');
        const ft = this.parseTypeNode();
        fields.push({ name: fn.value, type: ft, line: fn.line, col: fn.col });
        if (this.eatPunct(',')) {
          if (this.atPunct('}')) break;
          continue;
        }
        break;
      }
      this.expectPunct('}');
      node = { kind: 'object', fields, line: open.line, col: open.col };
    } else {
      this.fail(t, `expected a type but found ${describeToken(t)}`);
    }
    for (;;) {
      if (this.atPunct('[') && this.atPunct(']', 1)) {
        this.next();
        this.next();
        node = { kind: 'array', elem: node, line: node.line, col: node.col };
      } else if (this.atPunct('?')) {
        const q = this.next();
        node = { kind: 'optional', elem: node, line: q.line, col: q.col };
      } else {
        break;
      }
    }
    return node;
  }

  parseStatement(): Stmt {
    const t = this.peek();
    if (this.atPunct('{')) {
      const { body, line, col } = this.parseBlock();
      return { kind: 'block', body, line, col };
    }
    if (this.atPunct(';')) {
      const s = this.next();
      return { kind: 'block', body: [], line: s.line, col: s.col };
    }
    if (t.kind === 'ident') {
      switch (t.value) {
        case 'let':
        case 'const':
          return this.parseVarDecl(true);
        case 'if':
          return this.parseIf();
        case 'while':
          return this.parseWhile();
        case 'for':
          return this.parseFor();
        case 'return': {
          this.next();
          let value: Expr | undefined;
          const nt = this.peek();
          const noValue = nt.kind === 'eof' || (nt.kind === 'punct' && (nt.value === ';' || nt.value === '}')) || (nt.kind === 'ident' && STATEMENT_KEYWORDS.has(nt.value));
          if (!noValue) value = this.parseExpression();
          this.eatSemis();
          return { kind: 'return', value, line: t.line, col: t.col };
        }
        case 'break':
          this.next();
          this.eatSemis();
          return { kind: 'break', line: t.line, col: t.col };
        case 'continue':
          this.next();
          this.eatSemis();
          return { kind: 'continue', line: t.line, col: t.col };
        case 'import':
          return this.parseImport();
        case 'switch':
          return this.parseSwitch();
        case 'do':
          return this.parseDoWhile();
        case 'try':
          return this.parseTry();
        case 'throw': {
          this.next();
          const value = this.parseExpression();
          this.eatSemis();
          return { kind: 'throw', value, line: t.line, col: t.col };
        }
        case 'function':
          this.fail(t, 'nested functions are not supported in BloodScript v0.1 (declare functions at top level)');
          break;
        case 'else':
          this.fail(t, "unexpected 'else' without a matching 'if'");
          break;
        default:
          break;
      }
    }
    const expr = this.parseExpression();
    this.eatSemis();
    return { kind: 'expr', expr, line: t.line, col: t.col };
  }

  parseImport(): Stmt {
    const kw = this.next(); // 'import'
    this.expectPunct('{');
    const names: { imported: string; local: string }[] = [];
    if (!this.atPunct('}')) {
      for (;;) {
        const importedTok = this.expectIdent('imported name');
        let local = importedTok.value;
        if (this.atKw('as')) {
          this.next();
          local = this.expectIdent('local name after as').value;
        }
        names.push({ imported: importedTok.value, local });
        if (this.eatPunct(',')) {
          if (this.atPunct('}')) break;
          continue;
        }
        break;
      }
    }
    this.expectPunct('}');
    if (!this.atKw('from')) {
      this.fail(this.peek(), "expected 'from' after import list");
    }
    this.next();
    const specTok = this.peek();
    if (specTok.kind !== 'string') {
      this.fail(specTok, `import path must be a string literal, found ${describeToken(specTok)}`);
    }
    this.next();
    this.eatSemis();
    return { kind: 'import', specifier: specTok.value, names, line: kw.line, col: kw.col };
  }

  parseSwitch(): Stmt {
    const kw = this.next(); // 'switch'
    this.expectPunct('(');
    const disc = this.parseExpression();
    this.expectPunct(')');
    const open = this.expectPunct('{');
    const cases: SwitchCase[] = [];
    while (!this.atPunct('}')) {
      if (this.peek().kind === 'eof') this.fail(open, "unterminated switch: expected '}'");
      if (this.eatPunct(';')) continue;
      if (this.atKw('case')) {
        const c = this.next();
        const test = this.parseExpression();
        this.expectPunct(':');
        const body: Stmt[] = [];
        while (!this.atPunct('}') && !this.atKw('case') && !this.atKw('default')) {
          if (this.peek().kind === 'eof') this.fail(open, "unterminated switch: expected '}'");
          if (this.eatPunct(';')) continue;
          body.push(this.parseStatement());
        }
        cases.push({ test, body, line: c.line, col: c.col });
      } else if (this.atKw('default')) {
        const c = this.next();
        this.expectPunct(':');
        const body: Stmt[] = [];
        while (!this.atPunct('}') && !this.atKw('case') && !this.atKw('default')) {
          if (this.peek().kind === 'eof') this.fail(open, "unterminated switch: expected '}'");
          if (this.eatPunct(';')) continue;
          body.push(this.parseStatement());
        }
        cases.push({ test: null, body, line: c.line, col: c.col });
      } else {
        this.fail(this.peek(), "expected 'case' or 'default' in switch");
      }
    }
    this.next(); // '}'
    return { kind: 'switch', disc, cases, line: kw.line, col: kw.col };
  }

  parseDoWhile(): Stmt {
    const kw = this.next(); // 'do'
    const body = this.parseStatement();
    if (!this.atKw('while')) this.fail(this.peek(), "expected 'while' after do body");
    this.next();
    this.expectPunct('(');
    const test = this.parseExpression();
    this.expectPunct(')');
    this.eatSemis();
    return { kind: 'dowhile', body, test, line: kw.line, col: kw.col };
  }

  parseTry(): Stmt {
    const kw = this.next(); // 'try'
    const { body } = this.parseBlock();
    if (!this.atKw('catch')) this.fail(this.peek(), "expected 'catch' after try block");
    this.next();
    let catchVar: string | undefined;
    if (this.atPunct('(')) {
      this.next();
      const v = this.expectIdent('catch variable name');
      catchVar = v.value;
      this.expectPunct(')');
    }
    const cb = this.parseBlock();
    return { kind: 'try', body, catchVar, catchBody: cb.body, line: kw.line, col: kw.col };
  }

  parseBlock(): { body: Stmt[]; line: number; col: number } {
    const open = this.expectPunct('{');
    const body: Stmt[] = [];
    while (!this.atPunct('}')) {
      if (this.peek().kind === 'eof') this.fail(open, "unterminated block: expected '}'");
      if (this.eatPunct(';')) continue;
      body.push(this.parseStatement());
    }
    this.next(); // '}'
    return { body, line: open.line, col: open.col };
  }

  parseVarDecl(consumeTerminator: boolean): Stmt {
    const kw = this.next(); // let | const
    const declKind = kw.value as 'let' | 'const';
    const nameTok = this.expectIdent('variable name');
    let typeNode: TypeNode | undefined;
    if (this.eatPunct(':')) typeNode = this.parseTypeNode();
    let init: Expr | undefined;
    if (this.eatPunct('=')) init = this.parseExpression();
    if (consumeTerminator) this.eatSemis();
    return { kind: 'let', declKind, name: nameTok.value, typeNode, init, line: kw.line, col: kw.col };
  }

  parseIf(): Stmt {
    const kw = this.next();
    this.expectPunct('(');
    const test = this.parseExpression();
    this.expectPunct(')');
    const consequent = this.parseStatement();
    let alternate: Stmt | undefined;
    if (this.atKw('else')) {
      this.next();
      alternate = this.parseStatement();
    }
    return { kind: 'if', test, consequent, alternate, line: kw.line, col: kw.col };
  }

  parseWhile(): Stmt {
    const kw = this.next();
    this.expectPunct('(');
    const test = this.parseExpression();
    this.expectPunct(')');
    const body = this.parseStatement();
    return { kind: 'while', test, body, line: kw.line, col: kw.col };
  }

  parseFor(): Stmt {
    const kw = this.next();
    this.expectPunct('(');

    // for (let|const x of iterable) body
    const t0 = this.peek(0);
    const t1 = this.peek(1);
    const t2 = this.peek(2);
    if (t0.kind === 'ident' && (t0.value === 'let' || t0.value === 'const') && t1.kind === 'ident' && !RESERVED.has(t1.value) && t2.kind === 'ident' && t2.value === 'of') {
      const declKind = this.next().value as 'let' | 'const';
      const nameTok = this.next();
      this.next(); // 'of'
      const iterable = this.parseExpression();
      this.expectPunct(')');
      const body = this.parseStatement();
      return { kind: 'forof', declKind, name: nameTok.value, iterable, body, line: kw.line, col: kw.col };
    }

    let init: ForInit | undefined;
    if (!this.atPunct(';')) {
      if (this.atKw('let') || this.atKw('const')) {
        const d = this.parseVarDecl(false);
        if (d.kind !== 'let') throw new Error('unreachable');
        init = { ...d };
      } else {
        const e = this.parseExpression();
        init = { kind: 'expr', expr: e, line: e.line, col: e.col };
      }
    }
    this.expectPunct(';');
    let test: Expr | undefined;
    if (!this.atPunct(';')) test = this.parseExpression();
    this.expectPunct(';');
    let update: Expr | undefined;
    if (!this.atPunct(')')) update = this.parseExpression();
    this.expectPunct(')');
    const body = this.parseStatement();
    return { kind: 'for', init, test, update, body, line: kw.line, col: kw.col };
  }

  parseExpression(): Expr {
    return this.parseAssignment();
  }

  /** Returns true if the '(' at the current position is closed and followed by '=>'. */
  parenFollowedByArrow(): boolean {
    let depth = 0;
    for (let j = this.pos; j < this.tokens.length; j++) {
      const t = this.tokens[j];
      if (t.kind === 'eof') return false;
      if (t.kind === 'punct') {
        if (t.value === '(') depth++;
        else if (t.value === ')') {
          depth--;
          if (depth === 0) {
            const nx = this.tokens[Math.min(j + 1, this.tokens.length - 1)];
            return nx.kind === 'punct' && nx.value === '=>';
          }
        } else if (depth === 0 && (t.value === ';' || t.value === '{' || t.value === '}')) {
          return false;
        }
      }
    }
    return false;
  }

  tryParseArrow(): Expr | null {
    const start = this.peek();
    const params: ArrowParam[] = [];
    if (this.atPunct('(') && this.parenFollowedByArrow()) {
      this.next();
      if (!this.atPunct(')')) {
        for (;;) {
          const pn = this.peek();
          if (pn.kind !== 'ident' || RESERVED.has(pn.value)) {
            this.fail(pn, 'expected a parameter name in arrow function');
          }
          this.next();
          let typeNode: TypeNode | undefined;
          if (this.eatPunct(':')) typeNode = this.parseTypeNode();
          params.push({ name: pn.value, typeNode, line: pn.line, col: pn.col });
          if (this.eatPunct(',')) {
            if (this.atPunct(')')) break;
            continue;
          }
          break;
        }
      }
      this.expectPunct(')');
      this.expectPunct('=>');
    } else if (start.kind === 'ident' && !RESERVED.has(start.value) && this.atPunct('=>', 1)) {
      this.next();
      this.next();
      params.push({ name: start.value, line: start.line, col: start.col });
    } else {
      return null;
    }
    if (this.atPunct('{')) {
      const { body } = this.parseBlock();
      return { kind: 'arrow', params, body, line: start.line, col: start.col };
    }
    const e = this.parseAssignment();
    return { kind: 'arrow', params, body: [], exprBody: e, line: start.line, col: start.col };
  }

  parseAssignment(): Expr {
    const save = this.pos;
    const arrow = this.tryParseArrow();
    if (arrow) return arrow;
    this.pos = save;
    const left = this.parseConditional();
    const t = this.peek();
    if (t.kind === 'punct' && ASSIGN_OPS.has(t.value)) {
      if (left.kind !== 'ident' && left.kind !== 'member' && left.kind !== 'index') {
        this.fail(t, 'invalid assignment target');
      }
      this.next();
      const value = this.parseAssignment();
      return { kind: 'assign', op: t.value as AssignOp, target: left, value, line: left.line, col: left.col };
    }
    return left;
  }

  parseConditional(): Expr {
    const test = this.parseCoalesce();
    if (this.atPunct('?')) {
      const q = this.next();
      const consequent = this.parseAssignment();
      this.expectPunct(':');
      const alternate = this.parseAssignment();
      return { kind: 'cond', test, consequent, alternate, line: q.line, col: q.col };
    }
    return test;
  }

  parseCoalesce(): Expr {
    let left = this.parseOr();
    while (this.atPunct('??')) {
      const op = this.next();
      const right = this.parseOr();
      left = { kind: 'binary', op: '??', left, right, line: op.line, col: op.col };
    }
    return left;
  }

  parseOr(): Expr {
    let left = this.parseAnd();
    while (this.atPunct('||')) {
      const op = this.next();
      const right = this.parseAnd();
      left = { kind: 'logical', op: '||', left, right, line: op.line, col: op.col };
    }
    return left;
  }

  parseAnd(): Expr {
    let left = this.parseEquality();
    while (this.atPunct('&&')) {
      const op = this.next();
      const right = this.parseEquality();
      left = { kind: 'logical', op: '&&', left, right, line: op.line, col: op.col };
    }
    return left;
  }

  parseEquality(): Expr {
    let left = this.parseRelational();
    while (this.atPunct('==') || this.atPunct('!=')) {
      const op = this.next();
      const right = this.parseRelational();
      left = { kind: 'binary', op: op.value as '==' | '!=', left, right, line: op.line, col: op.col };
    }
    return left;
  }

  parseRelational(): Expr {
    let left = this.parseAdditive();
    while (this.atPunct('<') || this.atPunct('<=') || this.atPunct('>') || this.atPunct('>=')) {
      const op = this.next();
      const right = this.parseAdditive();
      left = { kind: 'binary', op: op.value as '<' | '<=' | '>' | '>=', left, right, line: op.line, col: op.col };
    }
    return left;
  }

  parseAdditive(): Expr {
    let left = this.parseMultiplicative();
    while (this.atPunct('+') || this.atPunct('-')) {
      const op = this.next();
      const right = this.parseMultiplicative();
      left = { kind: 'binary', op: op.value as '+' | '-', left, right, line: op.line, col: op.col };
    }
    return left;
  }

  parseMultiplicative(): Expr {
    let left = this.parseUnary();
    while (this.atPunct('*') || this.atPunct('/') || this.atPunct('%')) {
      const op = this.next();
      const right = this.parseUnary();
      left = { kind: 'binary', op: op.value as '*' | '/' | '%', left, right, line: op.line, col: op.col };
    }
    return left;
  }

  parseUnary(): Expr {
    const t = this.peek();
    if (t.kind === 'ident' && t.value === 'await') {
      this.next();
      const expr = this.parseUnary();
      return { kind: 'await', expr, line: t.line, col: t.col };
    }
    if (t.kind === 'punct' && (t.value === '-' || t.value === '!' || t.value === '+')) {
      this.next();
      const expr = this.parseUnary();
      return { kind: 'unary', op: t.value as '-' | '!' | '+', expr, line: t.line, col: t.col };
    }
    if (t.kind === 'punct' && (t.value === '++' || t.value === '--')) {
      this.next();
      const target = this.parseUnary();
      return { kind: 'update', op: t.value as '++' | '--', prefix: true, target, line: t.line, col: t.col };
    }
    return this.parsePostfix();
  }

  parsePostfix(): Expr {
    let expr = this.parsePrimary();
    for (;;) {
      const t = this.peek();
      if (this.atPunct('.')) {
        this.next();
        const prop = this.expectIdent('property name');
        expr = { kind: 'member', object: expr, property: prop.value, propLine: prop.line, propCol: prop.col, line: expr.line, col: expr.col };
        continue;
      }
      if (this.atPunct('[')) {
        this.next();
        const index = this.parseExpression();
        this.expectPunct(']');
        expr = { kind: 'index', object: expr, index, line: expr.line, col: expr.col };
        continue;
      }
      if (this.atPunct('(')) {
        this.next();
        const args: Expr[] = [];
        if (!this.atPunct(')')) {
          for (;;) {
            args.push(this.parseExpression());
            if (this.eatPunct(',')) {
              if (this.atPunct(')')) break;
              continue;
            }
            break;
          }
        }
        this.expectPunct(')');
        expr = { kind: 'call', callee: expr, args, line: expr.line, col: expr.col };
        continue;
      }
      if (t.kind === 'punct' && (t.value === '++' || t.value === '--')) {
        this.next();
        expr = { kind: 'update', op: t.value as '++' | '--', prefix: false, target: expr, line: expr.line, col: expr.col };
        continue;
      }
      break;
    }
    return expr;
  }

  parsePrimary(): Expr {
    const t = this.peek();
    if (t.kind === 'number') {
      this.next();
      return { kind: 'number', value: t.value, line: t.line, col: t.col };
    }
    if (t.kind === 'float') {
      this.next();
      return { kind: 'float', value: t.value, line: t.line, col: t.col };
    }
    if (t.kind === 'string') {
      this.next();
      return { kind: 'string', value: t.value, line: t.line, col: t.col };
    }
    if (t.kind === 'template') {
      this.next();
      return this.parseTemplate(t);
    }
    if (t.kind === 'ident') {
      if (t.value === 'true' || t.value === 'false') {
        this.next();
        return { kind: 'boolean', value: t.value === 'true', line: t.line, col: t.col };
      }
      if (t.value === 'null') {
        this.next();
        return { kind: 'null', line: t.line, col: t.col };
      }
      if (KEYWORDS.has(t.value)) {
        this.fail(t, `unexpected keyword '${t.value}'`);
      }
      this.next();
      return { kind: 'ident', name: t.value, line: t.line, col: t.col };
    }
    if (this.atPunct('(')) {
      this.next();
      const e = this.parseExpression();
      this.expectPunct(')');
      return e;
    }
    if (this.atPunct('[')) {
      const open = this.next();
      const elements: Expr[] = [];
      if (!this.atPunct(']')) {
        for (;;) {
          elements.push(this.parseExpression());
          if (this.eatPunct(',')) {
            if (this.atPunct(']')) break;
            continue;
          }
          break;
        }
      }
      this.expectPunct(']');
      return { kind: 'array', elements, line: open.line, col: open.col };
    }
    if (this.atPunct('{')) {
      const open = this.next();
      if (this.atPunct('}')) {
        this.fail(open, 'empty object literals are not supported in BloodScript v0.1');
      }
      const fields: ObjectLitField[] = [];
      for (;;) {
        const key = this.peek();
        if (key.kind !== 'ident' || (key.value !== 'true' && key.value !== 'false' && RESERVED.has(key.value))) {
          this.fail(key, `expected property name in object literal but found ${describeToken(key)}`);
        }
        this.next();
        this.expectPunct(':');
        const value = this.parseExpression();
        fields.push({ name: key.value, value, line: key.line, col: key.col });
        if (this.eatPunct(',')) {
          if (this.atPunct('}')) break;
          continue;
        }
        break;
      }
      this.expectPunct('}');
      return { kind: 'object', fields, line: open.line, col: open.col };
    }
    this.fail(t, `unexpected ${describeToken(t)}`);
  }

  parseTemplate(tok: Token): Expr {
    const raw = tok.value;
    const parts: (string | Expr)[] = [];
    let lit = '';
    let i = 0;
    while (i < raw.length) {
      const c = raw[i];
      if (c === '\\') {
        if (i + 1 >= raw.length) this.fail(tok, 'unterminated escape in template literal');
        const decoded = decodeEscape(raw[i + 1]);
        if (decoded === null) this.fail(tok, `unsupported escape sequence '\\${raw[i + 1]}' in template literal`);
        lit += decoded;
        i += 2;
        continue;
      }
      if (c === '$' && raw[i + 1] === '{') {
        if (lit.length > 0) {
          parts.push(lit);
          lit = '';
        }
        let depth = 1;
        let j = i + 2;
        let quote: string | null = null;
        let closed = false;
        while (j < raw.length) {
          const ch = raw[j];
          if (quote !== null) {
            if (ch === '\\') {
              j += 2;
              continue;
            }
            if (ch === quote) quote = null;
            j++;
            continue;
          }
          if (ch === '"' || ch === "'" || ch === '`') {
            quote = ch;
            j++;
            continue;
          }
          if (ch === '{') depth++;
          if (ch === '}') {
            depth--;
            if (depth === 0) {
              closed = true;
              break;
            }
          }
          j++;
        }
        if (!closed) this.fail(tok, "unterminated '${' in template literal");
        const src = raw.slice(i + 2, j);
        if (src.trim().length === 0) this.fail(tok, 'empty expression in template literal');
        let expr: Expr;
        try {
          expr = parseExpressionSource(src);
        } catch (err) {
          if (err instanceof CompileError) {
            this.fail(tok, `in template expression: ${err.diagnostics[0].message}`);
          }
          throw err;
        }
        parts.push(expr);
        i = j + 1;
        continue;
      }
      lit += c;
      i++;
    }
    if (lit.length > 0 || parts.length === 0) parts.push(lit);
    return { kind: 'template', parts, line: tok.line, col: tok.col };
  }
}
