export interface Pos {
  line: number;
  col: number;
}

export interface Diagnostic extends Pos {
  message: string;
  /** Optional source file for diagnostics that come from another file (e.g. a .bhtml page). */
  file?: string;
}

export class CompileError extends Error {
  diagnostics: Diagnostic[];

  constructor(diagnostics: Diagnostic[]) {
    super(diagnostics.map((d) => `${d.line}:${d.col}: ${d.message}`).join('\n'));
    this.name = 'CompileError';
    this.diagnostics = diagnostics;
  }
}

export function formatDiagnostics(file: string, diagnostics: Diagnostic[]): string {
  return diagnostics
    .map((d) => `${d.file ?? file}:${d.line}:${d.col}: error: ${d.message}`)
    .join('\n');
}
