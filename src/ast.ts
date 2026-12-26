import type { Pos } from './diagnostics.ts';

export type PrimName = 'number' | 'float' | 'string' | 'boolean' | 'void' | 'bytes';

export interface ObjectField {
  name: string;
  type: Type;
}

export type Type =
  | { kind: 'number' }
  | { kind: 'float' }
  | { kind: 'string' }
  | { kind: 'boolean' }
  | { kind: 'void' }
  | { kind: 'bytes' }
  | { kind: 'promise'; elem: Type }
  | { kind: 'event' }
  | { kind: 'element' }
  | { kind: 'json' }
  | { kind: 'optional'; elem: Type }
  | { kind: 'map'; key: Type; value: Type }
  | { kind: 'set'; elem: Type }
  | { kind: 'function'; params: Type[]; ret: Type }
  | { kind: 'null' }
  | { kind: 'array'; elem: Type }
  | { kind: 'object'; fields: ObjectField[]; objId: number; name: string; key: string };

export type TypeNode =
  | ({ kind: 'prim'; name: PrimName } & Pos)
  | ({ kind: 'array'; elem: TypeNode } & Pos)
  | ({ kind: 'object'; fields: TypeFieldNode[] } & Pos)
  | ({ kind: 'promise'; elem: TypeNode } & Pos)
  | ({ kind: 'event' } & Pos)
  | ({ kind: 'element' } & Pos)
  | ({ kind: 'json' } & Pos)
  | ({ kind: 'optional'; elem: TypeNode } & Pos)
  | ({ kind: 'map'; key: TypeNode; value: TypeNode } & Pos)
  | ({ kind: 'set'; elem: TypeNode } & Pos)
  | ({ kind: 'function'; params: TypeNode[]; ret: TypeNode } & Pos);

export interface TypeFieldNode extends Pos {
  name: string;
  type: TypeNode;
}

export interface Decl {
  id: number;
  name: string;
  type: Type;
  declKind: 'let' | 'const' | 'param' | 'forof';
  blood: string;
  pos: Pos;
}

export interface ObjectInfo {
  objId: number;
  name: string;
  key: string;
  fields: ObjectField[];
}

export interface FnInfo {
  name: string;
  params: Decl[];
  returnType: Type;
  body: Stmt[];
  pos: Pos;
  blood: string;
  calls: Set<string>;
  directStdio: boolean;
  usesStdio: boolean;
  async: boolean;
  /** Internal: block-bodied arrow function inferring its return type from `return` statements. */
  arrowInferReturn?: boolean;
  inferredReturn?: Type;
}

export interface RouteInfo {
  method: string;
  pattern: string;
  handler: FnInfo;
}

export type TplNode =
  | { kind: 'text'; text: string }
  | { kind: 'interp'; path: string[]; raw: boolean; line: number; col: number }
  | { kind: 'if'; path: string[]; children: TplNode[]; elseChildren: TplNode[]; line: number; col: number }
  | { kind: 'for'; varName: string; path: string[]; children: TplNode[]; line: number; col: number };

export interface TplProgram {
  /** Template path as written in the source (for diagnostics and generated fn names). */
  file: string;
  dataType: Type;
  nodes: TplNode[];
}

export type AssignOp = '=' | '+=' | '-=' | '*=' | '/=' | '%=';

export type Expr =
  | ({ kind: 'number'; value: string; ty?: Type } & Pos)
  | ({ kind: 'float'; value: string; ty?: Type } & Pos)
  | ({ kind: 'string'; value: string; ty?: Type } & Pos)
  | ({ kind: 'template'; parts: (string | Expr)[]; ty?: Type } & Pos)
  | ({ kind: 'boolean'; value: boolean; ty?: Type } & Pos)
  | ({ kind: 'ident'; name: string; decl?: Decl; ty?: Type } & Pos)
  | ({ kind: 'null'; ty?: Type } & Pos)
  | ({ kind: 'unary'; op: '-' | '!' | '+'; expr: Expr; ty?: Type } & Pos)
  | ({ kind: 'update'; op: '++' | '--'; prefix: boolean; target: Expr; ty?: Type } & Pos)
  | ({ kind: 'binary'; op: '+' | '-' | '*' | '/' | '%' | '<' | '<=' | '>' | '>=' | '==' | '!=' | '??'; left: Expr; right: Expr; ty?: Type } & Pos)
  | ({ kind: 'logical'; op: '&&' | '||'; left: Expr; right: Expr; ty?: Type } & Pos)
  | ({ kind: 'cond'; test: Expr; consequent: Expr; alternate: Expr; ty?: Type } & Pos)
  | ({ kind: 'await'; expr: Expr; ty?: Type } & Pos)
  | ({ kind: 'arrow'; params: ArrowParam[]; body: Stmt[]; exprBody?: Expr; ty?: Type } & Pos)
  | ({ kind: 'call'; callee: Expr; args: Expr[]; fn?: FnInfo; builtin?: 'console.log' | 'array.push' | 'array' | 'map' | 'set' | 'dom' | 'element' | 'event' | 'web' | 'json' | 'string' | 'array.join' | 'math' | 'global' | 'server'; webProp?: string; handler?: FnInfo; route?: RouteInfo; tpl?: TplProgram; dbShape?: ObjectInfo; withEvent?: boolean; ty?: Type } & Pos)
  | ({ kind: 'member'; object: Expr; property: string; propLine: number; propCol: number; ty?: Type } & Pos)
  | ({ kind: 'index'; object: Expr; index: Expr; ty?: Type } & Pos)
  | ({ kind: 'array'; elements: Expr[]; ty?: Type } & Pos)
  | ({ kind: 'object'; fields: ObjectLitField[]; obj?: ObjectInfo; ty?: Type } & Pos)
  | ({ kind: 'assign'; op: AssignOp; target: Expr; value: Expr; ty?: Type } & Pos);

export interface ObjectLitField extends Pos {
  name: string;
  value: Expr;
}

export interface ArrowParam extends Pos {
  name: string;
  typeNode?: TypeNode;
  decl?: Decl;
}

export interface SwitchCase extends Pos {
  /** null = default case. */
  test: Expr | null;
  body: Stmt[];
}

export type Stmt =
  | ({ kind: 'let'; declKind: 'let' | 'const'; name: string; typeNode?: TypeNode; init?: Expr; decl?: Decl } & Pos)
  | ({ kind: 'expr'; expr: Expr } & Pos)
  | ({ kind: 'block'; body: Stmt[] } & Pos)
  | ({ kind: 'if'; test: Expr; consequent: Stmt; alternate?: Stmt; narrowCons?: Decl; narrowAlt?: Decl } & Pos)
  | ({ kind: 'switch'; disc: Expr; cases: SwitchCase[] } & Pos)
  | ({ kind: 'dowhile'; body: Stmt; test: Expr } & Pos)
  | ({ kind: 'throw'; value: Expr } & Pos)
  | ({ kind: 'try'; body: Stmt[]; catchVar?: string; catchDecl?: Decl; catchBody: Stmt[] } & Pos)
  | ({ kind: 'while'; test: Expr; body: Stmt } & Pos)
  | ({ kind: 'for'; init?: ForInit; test?: Expr; update?: Expr; body: Stmt } & Pos)
  | ({ kind: 'forof'; declKind: 'let' | 'const'; name: string; iterable: Expr; body: Stmt; decl?: Decl } & Pos)
  | ({ kind: 'return'; value?: Expr } & Pos)
  | ({ kind: 'break' } & Pos)
  | ({ kind: 'continue' } & Pos)
  | ({ kind: 'import'; specifier: string; names: ImportName[] } & Pos)
  | ({ kind: 'func'; name: string; params: ParamNode[]; returnType?: TypeNode; body: Stmt[]; fn?: FnInfo; async?: boolean } & Pos);

export interface ImportName {
  imported: string;
  local: string;
}

export interface ParamNode extends Pos {
  name: string;
  typeNode: TypeNode;
}

export type ForInit =
  | ({ kind: 'let'; declKind: 'let' | 'const'; name: string; typeNode?: TypeNode; init?: Expr; decl?: Decl } & Pos)
  | { kind: 'expr'; expr: Expr; line: number; col: number };

export interface Program {
  body: Stmt[];
}

export function primType(name: PrimName): Type {
  switch (name) {
    case 'number': return { kind: 'number' };
    case 'float': return { kind: 'float' };
    case 'string': return { kind: 'string' };
    case 'boolean': return { kind: 'boolean' };
    case 'void': return { kind: 'void' };
    case 'bytes': return { kind: 'bytes' };
  }
}

export function typeToString(t: Type): string {
  switch (t.kind) {
    case 'number': return 'number';
    case 'float': return 'float';
    case 'string': return 'string';
    case 'boolean': return 'boolean';
    case 'void': return 'void';
    case 'bytes': return 'bytes';
    case 'promise': return `Promise<${typeToString(t.elem)}>`;
    case 'event': return 'Event';
    case 'element': return 'Element';
    case 'json': return 'Json';
    case 'optional': return `${typeToString(t.elem)}?`;
    case 'map': return `Map<${typeToString(t.key)}, ${typeToString(t.value)}>`;
    case 'set': return `Set<${typeToString(t.elem)}>`;
    case 'function': return `(${t.params.map(typeToString).join(', ')}) => ${typeToString(t.ret)}`;
    case 'null': return 'null';
    case 'array': return `${typeToString(t.elem)}[]`;
    case 'object': return `{ ${t.fields.map((f) => `${f.name}: ${typeToString(f.type)}`).join(', ')} }`;
  }
}

export function typeKey(t: Type): string {
  switch (t.kind) {
    case 'number': return 'number';
    case 'float': return 'float';
    case 'string': return 'string';
    case 'boolean': return 'boolean';
    case 'void': return 'void';
    case 'bytes': return 'bytes';
    case 'promise': return `promise<${typeKey(t.elem)}>`;
    case 'event': return 'event';
    case 'element': return 'element';
    case 'json': return 'json';
    case 'optional': return `opt<${typeKey(t.elem)}>`;
    case 'map': return `map<${typeKey(t.key)},${typeKey(t.value)}>`;
    case 'set': return `set<${typeKey(t.elem)}>`;
    case 'function': return `fn(${t.params.map(typeKey).join(',')})->${typeKey(t.ret)}`;
    case 'null': return 'null';
    case 'array': return `${typeKey(t.elem)}[]`;
    case 'object': return `{${t.fields.map((f) => `${f.name}:${typeKey(f.type)}`).join(',')}}`;
  }
}
