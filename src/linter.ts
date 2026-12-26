// BloodScript linter: small, deterministic static checks over the parsed AST.
// Rules: unused-variable, unused-import, unreachable-code. No type information is required,
// so linting works even when a file has type errors.
import { parse } from './parser.ts';
import type { Expr, Stmt } from './ast.ts';

export interface LintDiagnostic {
  line: number;
  col: number;
  severity: 'warning';
  rule: 'unused-variable' | 'unused-import' | 'unreachable-code';
  message: string;
}

interface VarRecord {
  name: string;
  line: number;
  col: number;
  used: boolean;
  reportUnused: boolean;
  kind: 'let' | 'param' | 'import' | 'loop' | 'catch';
}

export function lintSource(source: string): LintDiagnostic[] {
  const program = parse(source);
  const diags: LintDiagnostic[] = [];
  const scopes: Map<string, VarRecord>[] = [new Map()];
  const topImports: VarRecord[] = [];

  const current = (): Map<string, VarRecord> => scopes[scopes.length - 1];
  const declare = (name: string, line: number, col: number, kind: VarRecord['kind'], reportUnused: boolean): VarRecord => {
    const rec: VarRecord = { name, line, col, used: false, reportUnused, kind };
    current().set(name, rec);
    return rec;
  };
  const resolve = (name: string): VarRecord | undefined => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const r = scopes[i].get(name);
      if (r) return r;
    }
    return undefined;
  };
  const read = (name: string): void => {
    const r = resolve(name);
    if (r) r.used = true;
  };
  const report = (line: number, col: number, rule: LintDiagnostic['rule'], message: string): void => {
    diags.push({ line, col, severity: 'warning', rule, message });
  };

  const popScope = (): void => {
    const scope = scopes.pop();
    if (!scope) return;
    for (const r of scope.values()) {
      if (!r.reportUnused || r.used || r.name.startsWith('_')) continue;
      if (r.kind === 'import') report(r.line, r.col, 'unused-import', `unused import '${r.name}'`);
      else if (r.kind === 'let') report(r.line, r.col, 'unused-variable', `unused variable '${r.name}'`);
    }
  };

  const walkExpr = (e: Expr): void => {
    switch (e.kind) {
      case 'number':
      case 'float':
      case 'string':
      case 'boolean':
      case 'null':
        return;
      case 'ident':
        read(e.name);
        return;
      case 'template':
        for (const p of e.parts) if (typeof p !== 'string') walkExpr(p);
        return;
      case 'unary':
        walkExpr(e.expr);
        return;
      case 'update':
        walkExpr(e.target);
        return;
      case 'binary':
      case 'logical':
        walkExpr(e.left);
        walkExpr(e.right);
        return;
      case 'cond':
        walkExpr(e.test);
        walkExpr(e.consequent);
        walkExpr(e.alternate);
        return;
      case 'await':
        walkExpr(e.expr);
        return;
      case 'arrow': {
        scopes.push(new Map());
        for (const p of e.params) declare(p.name, p.line, p.col, 'param', false);
        if (e.exprBody) walkExpr(e.exprBody);
        else walkStmts(e.body);
        popScope();
        return;
      }
      case 'call':
        walkExpr(e.callee);
        for (const a of e.args) walkExpr(a);
        return;
      case 'member':
        walkExpr(e.object);
        return;
      case 'index':
        walkExpr(e.object);
        walkExpr(e.index);
        return;
      case 'array':
        for (const el of e.elements) walkExpr(el);
        return;
      case 'object':
        for (const f of e.fields) walkExpr(f.value);
        return;
      case 'assign':
        if (e.target.kind === 'ident') {
          if (e.op !== '=') read(e.target.name); // compound assignment reads the old value
        } else {
          walkExpr(e.target);
        }
        walkExpr(e.value);
        return;
    }
  };

  const scopedStmt = (s: Stmt): void => {
    if (s.kind === 'block') {
      walkStmts(s.body);
      return;
    }
    scopes.push(new Map());
    walkStmt(s);
    popScope();
  };

  const stmtTerminates = (s: Stmt): boolean => {
    switch (s.kind) {
      case 'return':
      case 'throw':
      case 'break':
      case 'continue':
        return true;
      case 'block':
        return blockTerminates(s.body);
      case 'if':
        return s.alternate !== undefined && stmtTerminates(s.consequent) && stmtTerminates(s.alternate);
      case 'switch':
        return s.cases.some((c) => c.test === null) && s.cases.every((c) => blockTerminates(c.body));
      case 'try':
        return blockTerminates(s.body) && blockTerminates(s.catchBody);
      default:
        return false;
    }
  };

  const blockTerminates = (stmts: Stmt[]): boolean => {
    if (stmts.length === 0) return false;
    return stmtTerminates(stmts[stmts.length - 1]);
  };

  function walkStmt(s: Stmt): void {
    switch (s.kind) {
      case 'import':
        for (const n of s.names) topImports.push(declare(n.local, s.line, s.col, 'import', true));
        return;
      case 'let':
        if (s.init) walkExpr(s.init);
        declare(s.name, s.line, s.col, 'let', scopes.length > 1);
        return;
      case 'expr':
        walkExpr(s.expr);
        return;
      case 'block':
        scopes.push(new Map());
        walkStmts(s.body);
        popScope();
        return;
      case 'if':
        walkExpr(s.test);
        scopedStmt(s.consequent);
        if (s.alternate) scopedStmt(s.alternate);
        return;
      case 'switch':
        walkExpr(s.disc);
        for (const c of s.cases) {
          if (c.test) walkExpr(c.test);
          scopes.push(new Map());
          walkStmts(c.body);
          popScope();
        }
        return;
      case 'dowhile':
        scopedStmt(s.body);
        walkExpr(s.test);
        return;
      case 'throw':
        walkExpr(s.value);
        return;
      case 'try':
        scopes.push(new Map());
        walkStmts(s.body);
        popScope();
        scopes.push(new Map());
        if (s.catchVar !== undefined) declare(s.catchVar, s.line, s.col, 'catch', false);
        walkStmts(s.catchBody);
        popScope();
        return;
      case 'while':
        walkExpr(s.test);
        scopedStmt(s.body);
        return;
      case 'for': {
        scopes.push(new Map());
        if (s.init) {
          if (s.init.kind === 'let') {
            if (s.init.init) walkExpr(s.init.init);
            declare(s.init.name, s.init.line, s.init.col, 'let', true);
          } else {
            walkExpr(s.init.expr);
          }
        }
        if (s.test) walkExpr(s.test);
        if (s.update) walkExpr(s.update);
        scopedStmt(s.body);
        popScope();
        return;
      }
      case 'forof':
        walkExpr(s.iterable);
        scopes.push(new Map());
        declare(s.name, s.line, s.col, 'loop', false);
        scopedStmt(s.body);
        popScope();
        return;
      case 'return':
        if (s.value) walkExpr(s.value);
        return;
      case 'break':
      case 'continue':
        return;
      case 'func':
        scopes.push(new Map());
        for (const p of s.params) declare(p.name, p.line, p.col, 'param', false);
        scopes.push(new Map());
        walkStmts(s.body);
        popScope();
        popScope();
        return;
    }
  }

  function walkStmts(stmts: Stmt[]): void {
    let terminatedAt: Stmt | null = null;
    for (const s of stmts) {
      if (terminatedAt) {
        report(s.line, s.col, 'unreachable-code', 'unreachable code');
        break;
      }
      walkStmt(s);
      if (s.kind !== 'func' && s.kind !== 'let' && stmtTerminates(s)) terminatedAt = s;
    }
  }

  walkStmts(program.body);
  // Top-level imports are reported at the end (all reads have been seen).
  for (const r of topImports) {
    if (!r.used && !r.name.startsWith('_')) report(r.line, r.col, 'unused-import', `unused import '${r.name}'`);
  }
  diags.sort((a, b) => (a.line - b.line) || (a.col - b.col) || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));
  return diags;
}
