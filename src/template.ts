// HTML template parser and type checker for BloodScript server mode.
//
// Syntax:
//   {{ path }}                 HTML-escaped interpolation of a data/loop field
//   {{{ path }}}               raw (unescaped) interpolation
//   {% if path %}...{% else %}...{% endif %}
//   {% for name in path %}...{% endfor %}
// Paths are dotted field names relative to the render() data object or an enclosing loop variable.
import type { TplNode, Type } from './ast.ts';
import { typeToString } from './ast.ts';

export interface TplDiagnostic {
  line: number;
  col: number;
  message: string;
}

interface RawToken {
  kind: 'text' | 'interp' | 'raw' | 'tag';
  text: string;
  line: number;
  col: number;
}

const PATH_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(\.[A-Za-z_$][A-Za-z0-9_$]*)*$/;

function tokenize(src: string): { tokens: RawToken[]; errors: TplDiagnostic[] } {
  const tokens: RawToken[] = [];
  const errors: TplDiagnostic[] = [];
  let i = 0;
  let line = 1;
  let col = 1;

  const advance = (n: number): void => {
    for (let k = 0; k < n; k++) {
      if (src[i] === '\n') {
        line++;
        col = 1;
      } else {
        col++;
      }
      i++;
    }
  };

  while (i < src.length) {
    const openInterp = src.indexOf('{{', i);
    const openTag = src.indexOf('{%', i);
    let next = -1;
    let kind: 'interp' | 'tag' = 'interp';
    if (openInterp >= 0 && (openTag < 0 || openInterp < openTag)) {
      next = openInterp;
      kind = 'interp';
    } else if (openTag >= 0) {
      next = openTag;
      kind = 'tag';
    }
    if (next < 0) {
      tokens.push({ kind: 'text', text: src.slice(i), line, col });
      advance(src.length - i);
      break;
    }
    if (next > i) {
      tokens.push({ kind: 'text', text: src.slice(i, next), line, col });
      advance(next - i);
    }
    const startLine = line;
    const startCol = col;
    if (kind === 'interp') {
      const raw = src.startsWith('{{{', i);
      const close = raw ? '}}}' : '}}';
      const end = src.indexOf(close, i + (raw ? 3 : 2));
      if (end < 0) {
        errors.push({ line: startLine, col: startCol, message: `unclosed '${raw ? '{{{' : '{{'}'` });
        return { tokens, errors };
      }
      const inner = src.slice(i + (raw ? 3 : 2), end).trim();
      tokens.push({ kind: raw ? 'raw' : 'interp', text: inner, line: startLine, col: startCol });
      advance(end + close.length - i);
    } else {
      const end = src.indexOf('%}', i + 2);
      if (end < 0) {
        errors.push({ line: startLine, col: startCol, message: "unclosed '{%'" });
        return { tokens, errors };
      }
      const inner = src.slice(i + 2, end).trim();
      tokens.push({ kind: 'tag', text: inner, line: startLine, col: startCol });
      advance(end + 2 - i);
    }
  }
  return { tokens, errors };
}

function parsePath(text: string): string[] | null {
  if (!PATH_RE.test(text)) return null;
  return text.split('.');
}

export function parseTemplate(src: string): { nodes: TplNode[]; errors: TplDiagnostic[] } {
  const { tokens, errors } = tokenize(src);
  if (errors.length > 0) return { nodes: [], errors };

  interface Block {
    kind: 'root' | 'if' | 'for';
    children: TplNode[];
    elseChildren?: TplNode[];
    inElse?: boolean;
    node?: TplNode;
    line: number;
    col: number;
  }
  const stack: Block[] = [{ kind: 'root', children: [], line: 1, col: 1 }];
  const current = (): TplNode[] => {
    const top = stack[stack.length - 1];
    return top.inElse && top.elseChildren ? top.elseChildren : top.children;
  };

  for (const tok of tokens) {
    if (tok.kind === 'text') {
      if (tok.text.length > 0) current().push({ kind: 'text', text: tok.text });
      continue;
    }
    if (tok.kind === 'interp' || tok.kind === 'raw') {
      const path = parsePath(tok.text);
      if (!path) {
        errors.push({ line: tok.line, col: tok.col, message: `invalid template expression '${tok.text}' (expected a field path like name or user.name)` });
        continue;
      }
      current().push({ kind: 'interp', path, raw: tok.kind === 'raw', line: tok.line, col: tok.col });
      continue;
    }
    // tags
    const tag = tok.text;
    if (tag === 'else') {
      const top = stack[stack.length - 1];
      if (top.kind !== 'if' || top.inElse) {
        errors.push({ line: tok.line, col: tok.col, message: "'{% else %}' must be inside an '{% if %}' block" });
        continue;
      }
      top.inElse = true;
      continue;
    }
    if (tag === 'endif' || tag === 'endfor') {
      const top = stack[stack.length - 1];
      const expected = tag === 'endif' ? 'if' : 'for';
      if (top.kind !== expected) {
        errors.push({ line: tok.line, col: tok.col, message: `unexpected '{% ${tag} %}'` });
        continue;
      }
      stack.pop();
      const completed = top.node as TplNode;
      current().push(completed);
      continue;
    }
    if (tag.startsWith('if ')) {
      const path = parsePath(tag.slice(3).trim());
      if (!path) {
        errors.push({ line: tok.line, col: tok.col, message: `invalid 'if' expression in '{% ${tag} %}'` });
        continue;
      }
      const node: TplNode = { kind: 'if', path, children: [], elseChildren: [], line: tok.line, col: tok.col };
      stack.push({ kind: 'if', children: node.children, elseChildren: node.elseChildren, node, line: tok.line, col: tok.col });
      continue;
    }
    if (tag.startsWith('for ')) {
      const m = /^for\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+in\s+(\S+)$/.exec(tag);
      const path = m ? parsePath(m[2]) : null;
      if (!m || !path) {
        errors.push({ line: tok.line, col: tok.col, message: `invalid loop tag '{% ${tag} %}' (expected '{% for item in items %}')` });
        continue;
      }
      const node: TplNode = { kind: 'for', varName: m[1], path, children: [], line: tok.line, col: tok.col };
      stack.push({ kind: 'for', children: node.children, node, line: tok.line, col: tok.col });
      continue;
    }
    errors.push({ line: tok.line, col: tok.col, message: `unknown template tag '{% ${tag} %}' (supported: if, else, endif, for, endfor)` });
  }

  if (stack.length > 1) {
    const open = stack[stack.length - 1];
    errors.push({ line: open.line, col: open.col, message: `unclosed '{% ${open.kind} %}' block (missing '{% end${open.kind} %}')` });
  }
  return { nodes: stack[0].children, errors };
}

// ---------------------------------------------------------------- type checking

interface Local {
  name: string;
  type: Type;
}

interface Scope {
  dataType: Type;
  locals: Local[];
}

function isRenderable(t: Type): boolean {
  return t.kind === 'string' || t.kind === 'number' || t.kind === 'float' || t.kind === 'boolean';
}

function resolvePath(path: string[], scope: Scope): { type: Type } | { error: string } {
  const [first, ...rest] = path;
  let cur: Type;
  let owner = '';
  const local = [...scope.locals].reverse().find((l) => l.name === first);
  if (local) {
    cur = local.type;
    owner = first;
  } else {
    if (scope.dataType.kind !== 'object') return { error: `unknown template variable '${first}'` };
    const f = scope.dataType.fields.find((x) => x.name === first);
    if (!f) return { error: `unknown template variable '${first}' (data fields: ${scope.dataType.fields.map((x) => x.name).join(', ')})` };
    cur = f.type;
    owner = first;
  }
  for (const part of rest) {
    if (cur.kind !== 'object') return { error: `'${owner}' is of type ${typeToString(cur)} and has no field '${part}'` };
    const f = cur.fields.find((x) => x.name === part);
    if (!f) return { error: `'${owner}' has no field '${part}'` };
    cur = f.type;
    owner = `${owner}.${part}`;
  }
  return { type: cur };
}

export function checkTemplateTypes(nodes: TplNode[], dataType: Type): TplDiagnostic[] {
  const errors: TplDiagnostic[] = [];
  const scope: Scope = { dataType, locals: [] };
  const walk = (list: TplNode[]): void => {
    for (const n of list) {
      if (n.kind === 'text') continue;
      if (n.kind === 'interp') {
        const r = resolvePath(n.path, scope);
        if ('error' in r) {
          errors.push({ line: n.line, col: n.col, message: r.error });
        } else if (!isRenderable(r.type)) {
          errors.push({ line: n.line, col: n.col, message: `cannot render a value of type ${typeToString(r.type)} ('${n.path.join('.')}')` });
        }
        continue;
      }
      if (n.kind === 'if') {
        const r = resolvePath(n.path, scope);
        if ('error' in r) errors.push({ line: n.line, col: n.col, message: r.error });
        else if (r.type.kind !== 'boolean') errors.push({ line: n.line, col: n.col, message: `'if' condition '${n.path.join('.')}' must be boolean, got ${typeToString(r.type)}` });
        walk(n.children);
        walk(n.elseChildren);
        continue;
      }
      if (n.kind === 'for') {
        const r = resolvePath(n.path, scope);
        if ('error' in r) {
          errors.push({ line: n.line, col: n.col, message: r.error });
        } else if (r.type.kind !== 'array') {
          errors.push({ line: n.line, col: n.col, message: `'for' needs an array, but '${n.path.join('.')}' is ${typeToString(r.type)}` });
        } else if (r.type.elem.kind === 'array' || r.type.elem.kind === 'void') {
          errors.push({ line: n.line, col: n.col, message: `cannot loop over elements of type ${typeToString(r.type.elem)} here` });
        } else {
          scope.locals.push({ name: n.varName, type: r.type.elem });
          walk(n.children);
          scope.locals.pop();
          continue;
        }
        walk(n.children);
      }
    }
  };
  walk(nodes);
  return errors;
}

export interface CompiledTemplate {
  nodes: TplNode[];
  errors: TplDiagnostic[];
}

export function compileTemplate(src: string, dataType: Type): CompiledTemplate {
  const parsed = parseTemplate(src);
  if (parsed.errors.length > 0) return { nodes: [], errors: parsed.errors };
  const typeErrors = checkTemplateTypes(parsed.nodes, dataType);
  return { nodes: parsed.nodes, errors: typeErrors };
}
