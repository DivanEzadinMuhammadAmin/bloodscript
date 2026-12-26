// BloodScript API doc generator: turns top-level functions and const declarations with
// doc comments (`/// line` or `/** block */`) into Markdown reference pages.
import { parse } from './parser.ts';
import type { Stmt, TypeNode } from './ast.ts';

export function printTypeNode(t: TypeNode): string {
  switch (t.kind) {
    case 'prim':
      return t.name;
    case 'array': {
      const inner = printTypeNode(t.elem);
      return t.elem.kind === 'function' || t.elem.kind === 'optional' ? `(${inner})[]` : `${inner}[]`;
    }
    case 'optional': {
      const inner = printTypeNode(t.elem);
      return t.elem.kind === 'function' ? `(${inner})?` : `${inner}?`;
    }
    case 'map':
      return `Map<${printTypeNode(t.key)}, ${printTypeNode(t.value)}>`;
    case 'set':
      return `Set<${printTypeNode(t.elem)}>`;
    case 'promise':
      return `Promise<${printTypeNode(t.elem)}>`;
    case 'function':
      return `(${t.params.map(printTypeNode).join(', ')}) => ${printTypeNode(t.ret)}`;
    case 'object':
      return `{ ${t.fields.map((f) => `${f.name}: ${printTypeNode(f.type)}`).join(', ')} }`;
    case 'event':
      return 'Event';
    case 'element':
      return 'Element';
    case 'json':
      return 'Json';
  }
}

/** Extracts a doc comment immediately above `line` (1-based): `///` lines or a `/** ... *​/` block. */
export function docCommentAbove(lines: string[], line: number): string | undefined {
  let i = line - 2; // 0-based index of the line above
  if (i < 0) return undefined;
  const above = lines[i].trim();
  if (above.endsWith('*/')) {
    // Block comment: find its start.
    let start = i;
    while (start >= 0 && !lines[start].includes('/*')) start--;
    if (start < 0) return undefined;
    const first = lines[start].trim();
    if (!first.startsWith('/**')) return undefined;
    const out: string[] = [];
    for (let k = start; k <= i; k++) {
      let text = lines[k].trim();
      if (k === start) text = text.slice(3);
      if (k === i) text = text.replace(/\*\/\s*$/, '');
      text = text.replace(/^\*\s?/, '').trimEnd();
      out.push(text);
    }
    const joined = out.join('\n').trim();
    return joined.length > 0 ? joined : undefined;
  }
  if (!above.startsWith('///')) return undefined;
  const collected: string[] = [];
  while (i >= 0) {
    const t = lines[i].trim();
    if (!t.startsWith('///')) break;
    collected.unshift(t.slice(3).replace(/^ /, ''));
    i--;
  }
  const joined = collected.join('\n').trim();
  return joined.length > 0 ? joined : undefined;
}

export interface DocItem {
  kind: 'function' | 'const';
  name: string;
  signature: string;
  doc?: string;
  line: number;
}

export function collectDocs(source: string): DocItem[] {
  const program = parse(source);
  const lines = source.split(/\r?\n/);
  const items: DocItem[] = [];
  for (const s of program.body) {
    if (s.kind === 'func') {
      const params = s.params.map((p) => `${p.name}: ${printTypeNode(p.typeNode)}`).join(', ');
      const ret = s.returnType ? printTypeNode(s.returnType) : 'void';
      const prefix = s.async ? 'async ' : '';
      items.push({
        kind: 'function',
        name: s.name,
        signature: `${prefix}function ${s.name}(${params}): ${ret}`,
        doc: docCommentAbove(lines, s.line),
        line: s.line,
      });
    } else if (s.kind === 'let' && s.declKind === 'const') {
      const ann = s.typeNode ? `: ${printTypeNode(s.typeNode)}` : '';
      items.push({
        kind: 'const',
        name: s.name,
        signature: `const ${s.name}${ann}`,
        doc: docCommentAbove(lines, s.line),
        line: s.line,
      });
    }
  }
  return items;
}

export function renderMarkdown(fileLabel: string, items: DocItem[]): string {
  const out: string[] = [`# BloodScript API: ${fileLabel}`, ''];
  const funcs = items.filter((i) => i.kind === 'function');
  const consts = items.filter((i) => i.kind === 'const');
  if (funcs.length === 0 && consts.length === 0) {
    out.push('_No top-level functions or constants._', '');
    return out.join('\n');
  }
  if (funcs.length > 0) {
    out.push('## Functions', '');
    for (const f of funcs) {
      out.push(`### \`${f.signature}\``, '');
      if (f.doc) out.push(f.doc, '');
    }
  }
  if (consts.length > 0) {
    out.push('## Constants', '');
    for (const c of consts) {
      out.push(`### \`${c.signature}\``, '');
      if (c.doc) out.push(c.doc, '');
    }
  }
  return out.join('\n');
}

export function generateDocs(files: { label: string; source: string }[]): string {
  const sections = files.map((f) => renderMarkdown(f.label, collectDocs(f.source)));
  return sections.join('\n---\n\n').replace(/\s*$/, '\n');
}
