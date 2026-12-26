// BHTML (.bhtml) pages: HTML with embedded BloodScript islands.
//
//   <?blood>  ...  <blood?>      statements (run on the server, no output)
//   <?blood=  expr  <blood?>     echo, HTML-escaped
//   <?blood!= expr  <blood?>     echo, raw (unescaped)
//
// Everything outside tags is literal HTML/CSS/JS. A page is compiled into a top-level
// BloodScript function `__bs_page_...(): string` appended to the server program, so page code can
// use req/res/session/db*, top-level globals/functions of server.bloodscript, and page("...") partials.
import path from 'node:path';

/** Generated page functions start with `function <name>(): string {` + `let __bs_out = "";`. */
export const BHTML_BODY_OFFSET = 2;

/** Virtual line base used to tag AST positions that belong to a .bhtml page (decoded after checking). */
export const PAGE_LINE_BASE = 1_000_000;

export interface BhtmlDiagnostic {
  line: number;
  col: number;
  message: string;
}

export interface BhtmlLineMap {
  /** Original .bhtml line for this generated body line. */
  origLine: number;
  /** Original column corresponding to generated column 1. */
  colBase: number;
  /** Column override inside an echo statement (the expression text). */
  expr?: { genStart: number; origCol: number };
}

export interface BhtmlPageSource {
  source: string;
  /** One entry per generated body line (generated line = index + 1 + BHTML_BODY_OFFSET). */
  lineMap: BhtmlLineMap[];
  errors: BhtmlDiagnostic[];
}

/** Deterministic function name for a page path relative to the server entry directory. */
export function pageFnName(rel: string): string {
  const clean = rel
    .replace(/\.bhtml$/i, '')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'page';
  let hash = 5381;
  for (let i = 0; i < rel.length; i++) hash = ((hash * 33) ^ rel.charCodeAt(i)) >>> 0;
  return `__bs_page_${clean}_${hash.toString(16)}`;
}

/** Resolves a page() path literal relative to the server entry directory. */
export function resolvePagePath(baseDir: string, file: string): { abs: string; rel: string; fnName: string } {
  const abs = path.resolve(baseDir, file);
  const rel = path.relative(baseDir, abs).split(path.sep).join('/');
  return { abs, rel, fnName: pageFnName(rel) };
}

/** Quotes text as a BloodScript double-quoted string literal (only escapes BloodScript supports). */
export function quoteBloodString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else out += ch;
  }
  return out + '"';
}

/** Compiles one .bhtml file into a BloodScript function source with a line map for diagnostics. */
export function compileBhtmlPage(src: string, fnName: string): BhtmlPageSource {
  const text = src.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const bodyLines: string[] = [];
  const lineMap: BhtmlLineMap[] = [];
  const errors: BhtmlDiagnostic[] = [];

  const addLine = (origLine: number, colBase: number, stmt: string, expr?: { genStart: number; origCol: number }): void => {
    bodyLines.push(stmt);
    lineMap.push(expr ? { origLine, colBase, expr } : { origLine, colBase });
  };

  const emitHtml = (html: string, startLine: number): void => {
    if (html.length === 0) return;
    const parts = html.split('\n');
    for (let k = 0; k < parts.length; k++) {
      let piece = parts[k];
      if (k < parts.length - 1) piece += '\n';
      if (piece.length === 0) continue;
      addLine(startLine + k, 1, `__bs_out += ${quoteBloodString(piece)};`);
    }
  };

  const OPENERS = ['<?blood!=', '<?blood=', '<?blood>'];
  const CLOSE = '<blood?>';
  let i = 0;
  let line = 1;
  let col = 1;
  const advance = (n: number): void => {
    for (let k = 0; k < n && i < text.length; k++) {
      if (text[i] === '\n') {
        line++;
        col = 1;
      } else {
        col++;
      }
      i++;
    }
  };

  while (i < text.length) {
    let bestIdx = -1;
    let bestOp = '';
    for (const op of OPENERS) {
      const idx = text.indexOf(op, i);
      if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) {
        bestIdx = idx;
        bestOp = op;
      }
    }
    if (bestIdx < 0) {
      emitHtml(text.slice(i), line);
      advance(text.length - i);
      break;
    }
    if (bestIdx > i) {
      const html = text.slice(i, bestIdx);
      emitHtml(html, line);
      advance(html.length);
    }
    const openLine = line;
    const openCol = col;
    const isEcho = bestOp !== '<?blood>';
    const rawEcho = bestOp === '<?blood!=';
    advance(bestOp.length);
    const contentStartLine = line;
    const contentStartCol = col;
    const closeIdx = text.indexOf(CLOSE, i);
    if (closeIdx < 0) {
      errors.push({
        line: openLine,
        col: openCol,
        message: isEcho ? 'unclosed <?blood= echo (missing <blood?>)' : 'unclosed <?blood> block (missing <blood?>)',
      });
      break;
    }
    const content = text.slice(i, closeIdx);
    advance(content.length + CLOSE.length);

    if (!isEcho) {
      // Code block: each original source line becomes one generated line (blank lines are skipped).
      const codeLines = content.split('\n');
      for (let k = 0; k < codeLines.length; k++) {
        const piece = codeLines[k];
        if (piece.trim().length === 0) continue;
        const origLine = contentStartLine + k;
        const baseCol = k === 0 ? contentStartCol : 1;
        addLine(origLine, baseCol, piece);
      }
      continue;
    }

    const trimmed = content.trim();
    if (trimmed.length === 0) {
      errors.push({ line: openLine, col: openCol, message: 'empty <?blood= / <?blood!= echo expression' });
      continue;
    }
    // Keep the generated echo on one line (newlines inside the expression become spaces).
    // Echo expressions go through internal server builtins (__bs_bhtml_raw / __bs_bhtml_esc) which
    // type-check scalars and convert them to text in the server code generator.
    const expr = trimmed.replace(/\s*\n\s*/g, ' ');
    const leading = content.length - content.trimStart().length;
    const lead = content.slice(0, leading);
    const leadNewlines = (lead.match(/\n/g) ?? []).length;
    const exprOrigLine = contentStartLine + leadNewlines;
    const exprOrigCol = leadNewlines === 0 ? contentStartCol + leading : lead.length - lead.lastIndexOf('\n');
    const prefix = rawEcho ? '__bs_out += __bs_bhtml_raw(' : '__bs_out += __bs_bhtml_esc(';
    const stmt = `${prefix}${expr});`;
    addLine(exprOrigLine, exprOrigCol, stmt, { genStart: prefix.length + 1, origCol: exprOrigCol });
  }

  const header = [`function ${fnName}(): string {`, 'let __bs_out = "";'];
  const footer = ['return __bs_out;', '}'];
  const source = [...header, ...bodyLines, ...footer].join('\n') + '\n';
  return { source, lineMap, errors };
}

/** Maps a position in generated page function source back to the original .bhtml line/column. */
export function remapPagePosition(lineMap: BhtmlLineMap[], genLine: number, genCol: number): { line: number; col: number } {
  const idx = genLine - 1 - BHTML_BODY_OFFSET;
  if (lineMap.length === 0) return { line: 1, col: 1 };
  if (idx < 0) return { line: lineMap[0].origLine, col: 1 };
  if (idx >= lineMap.length) return { line: lineMap[lineMap.length - 1].origLine, col: 1 };
  const entry = lineMap[idx];
  if (entry.expr && genCol >= entry.expr.genStart) {
    return { line: entry.origLine, col: entry.expr.origCol + (genCol - entry.expr.genStart) };
  }
  return { line: entry.origLine, col: entry.colBase + Math.max(0, genCol - 1) };
}

/** Encodes a mapped .bhtml position into the virtual line range reserved for a page index. */
export function encodePagePosition(mapped: { line: number; col: number }, pageIndex: number): { line: number; col: number } {
  return { line: PAGE_LINE_BASE * (pageIndex + 1) + mapped.line, col: mapped.col };
}

/** Decodes a virtual diagnostic line back to { pageIndex, line } (or null when not a page line). */
export function decodePageLine(line: number, pageCount: number): { pageIndex: number; line: number } | null {
  if (line < PAGE_LINE_BASE) return null;
  const pageIndex = Math.floor(line / PAGE_LINE_BASE) - 1;
  if (pageIndex < 0 || pageIndex >= pageCount) return null;
  return { pageIndex, line: line - PAGE_LINE_BASE * (pageIndex + 1) };
}
