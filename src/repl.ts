// BloodScript REPL: line-oriented persistent session backed by the JavaScript backend and Node's vm.
// Declarations, functions and mutations persist across inputs; expressions print their value.
import readline from 'node:readline';
import vm from 'node:vm';
import { parse } from './parser.ts';
import { check } from './checker.ts';
import { generateJs } from './codegen_js.ts';
import { CompileError } from './diagnostics.ts';

export interface ReplSession {
  /** Evaluates one line; prints output/errors through the session's print callback. */
  evaluate(line: string): 'ok' | 'exit' | 'reset';
}

function newContext(print: (line: string) => void): vm.Context {
  return vm.createContext({
    console: {
      log: (...args: unknown[]): void => {
        print(args.map((a) => (typeof a === 'string' ? a : String(a))).join(' '));
      },
    },
    structuredClone: (value: unknown): unknown => structuredClone(value),
  });
}

export function createReplSession(print: (line: string) => void): ReplSession {
  let context = newContext(print);
  let history: string[] = [];
  let prevCount = 0;
  let prevVarNames = new Map<string, string>();

  const printCompileError = (err: CompileError): void => {
    for (const d of err.diagnostics) print(`error: ${d.message}`);
  };

  const evaluate = (line: string): 'ok' | 'exit' | 'reset' => {
    const trimmed = line.trim();
    if (trimmed === '') return 'ok';
    if (trimmed === ':exit' || trimmed === ':quit') return 'exit';
    if (trimmed === ':reset') {
      context = newContext(print);
      history = [];
      prevCount = 0;
      prevVarNames = new Map();
      return 'reset';
    }
    if (trimmed === ':help') {
      print(':help            show this help');
      print(':exit / :quit    leave the REPL');
      print(':reset           forget all definitions and variables');
      print('Expressions print their value; declarations, functions and statements persist across lines.');
      return 'ok';
    }
    if (trimmed.startsWith(':')) {
      print(`unknown REPL command '${trimmed.split(/\s+/)[0]}' (try :help)`);
      return 'ok';
    }

    const rawCandidate = [...history, line].join('\n') + '\n';
    let rawRes;
    try {
      rawRes = check(parse(rawCandidate));
    } catch (err) {
      if (err instanceof CompileError) {
        printCompileError(err);
        return 'ok';
      }
      throw err;
    }

    let runRes = rawRes;
    let candidate = rawCandidate;
    let chunkText = line;

    // A single new expression of a printable type is wrapped in console.log(...) so its value is shown.
    if (rawRes.topStmts.length === prevCount + 1) {
      const st = rawRes.topStmts[prevCount];
      if (
        st.kind === 'expr' &&
        st.expr.kind !== 'assign' &&
        st.expr.kind !== 'update' &&
        st.expr.ty &&
        (st.expr.ty.kind === 'number' || st.expr.ty.kind === 'float' || st.expr.ty.kind === 'string' || st.expr.ty.kind === 'boolean')
      ) {
        const exprText = line.trim().replace(/;+\s*$/, '');
        const wrappedLine = `console.log(${exprText});`;
        const wrappedCandidate = [...history, wrappedLine].join('\n') + '\n';
        try {
          const wrappedRes = check(parse(wrappedCandidate));
          if (wrappedRes.topStmts.length === prevCount + 1) {
            runRes = wrappedRes;
            candidate = wrappedCandidate;
            chunkText = wrappedLine;
          }
        } catch (err) {
          if (!(err instanceof CompileError)) throw err;
          // Fall back to executing the raw expression statement without printing.
        }
      }
    }

    let code: string;
    try {
      code = generateJs(runRes, { replStart: prevCount });
    } catch (err) {
      if (err instanceof CompileError) {
        printCompileError(err);
        return 'ok';
      }
      throw err;
    }
    // Adding a function changes checker declaration ids of existing top-level variables
    // (functions are registered before top-level statements are checked), so carry the values
    // of existing variables over to their new generated names.
    const newVarNames = new Map<string, string>();
    for (const st of runRes.topStmts) {
      if (st.kind === 'let' && st.decl) newVarNames.set(st.decl.name, st.decl.blood);
    }
    const migrations: string[] = [];
    for (const [name, oldBlood] of prevVarNames) {
      const newBlood = newVarNames.get(name);
      if (newBlood && newBlood !== oldBlood) migrations.push(`${newBlood} = ${oldBlood};`);
    }
    const scriptCode = (migrations.length > 0 ? migrations.join('\n') + '\n' : '') + code;
    try {
      new vm.Script(scriptCode, { filename: 'repl' }).runInContext(context);
    } catch (err) {
      print(`runtime error: ${(err as Error).message}`);
      return 'ok';
    }
    history.push(chunkText);
    prevCount = runRes.topStmts.length;
    prevVarNames = newVarNames;
    void candidate;
    return 'ok';
  };

  return { evaluate };
}

export async function runRepl(): Promise<number> {
  const interactive = Boolean((process.stdin as NodeJS.ReadStream).isTTY);
  const session = createReplSession((line) => process.stdout.write(line + '\n'));
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: interactive,
    prompt: 'bs> ',
  });
  if (interactive) {
    process.stdout.write('BloodScript REPL — :help for commands, :exit to quit\n');
    rl.prompt();
  }
  rl.on('SIGINT', () => {
    rl.close();
  });
  for await (const line of rl) {
    const r = session.evaluate(line);
    if (r === 'exit') {
      rl.close();
      break;
    }
    if (interactive) rl.prompt();
  }
  return 0;
}
