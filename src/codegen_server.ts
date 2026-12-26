// Server-mode code generator: compiles BloodScript server programs to Blood native executables.
// The generated Blood program contains a small HTTP/1.1 server over std.sys.Net (no external packages),
// request/response runtime helpers, route dispatch, compiled HTML templates and the user's code with
// top-level globals lowered into a BsState struct and req/res access threaded as `mut rq: BswCtx`.
import type { ArrowParam, Decl, Expr, FnInfo, ObjectInfo, RouteInfo, Stmt, TplNode, TplProgram, Type } from './ast.ts';
import { primType, typeToString } from './ast.ts';
import type { CheckResult } from './checker.ts';
import { fieldBlood, mangle } from './checker.ts';
import { analyzeEffects, JSON_STRING_HELPER, rejectStoredFunctions, stmtsCanThrow, type BloodEffects } from './codegen.ts';
import { BLOOD_LIB_RUNTIME, BloodJsonEncoders, bloodTypeName } from './codegen_blood_runtime.ts';
import { CompileError } from './diagnostics.ts';

export interface ServerOutput {
  blood: string;
  port: string;
  routes: { method: string; pattern: string }[];
  staticCount: number;
  templateCount: number;
  /** True when the program uses the SQLite built-ins (dbOpen/dbExec/dbQuery/dbScript). */
  usesDb: boolean;
  dbPath: string | null;
}

/** Package manifest for generated server programs; DB programs add the sql + sql.sqlite dependencies. */
export function serverPackageManifest(usesDb: boolean): string {
  const base = 'Package {\n    name: "bs_app"\n    src: "."\n    entry: "bs_script.main"\n';
  if (!usesDb) return base + '}\n';
  return (
    base +
    '    deps: [\n' +
    '        Dep { name: "sql", source: .Blood, caps: [.Clock] }\n' +
    '        Dep { name: "sql.sqlite", source: .Blood, caps: [.Clock, .Fs, .Stdio] }\n' +
    '    ]\n' +
    '    grants: [\n' +
    '        Grant { via: ["sql.sqlite", "bsqlite"], caps: [.Clock, .Fs, .Stdio] }\n' +
    '    ]\n' +
    '}\n'
  );
}

export function generateServer(res: CheckResult): ServerOutput {
  rejectStoredFunctions(res);
  return new ServerGenerator(res).run();
}

function visitExpr(e: Expr, onExpr: (e: Expr) => void): void {
  onExpr(e);
  switch (e.kind) {
    case 'number': case 'float': case 'string': case 'boolean': case 'ident': case 'null':
      return;
    case 'template':
      for (const p of e.parts) if (typeof p !== 'string') visitExpr(p, onExpr);
      return;
    case 'unary':
      visitExpr(e.expr, onExpr);
      return;
    case 'update':
      visitExpr(e.target, onExpr);
      return;
    case 'binary': case 'logical':
      visitExpr(e.left, onExpr);
      visitExpr(e.right, onExpr);
      return;
    case 'cond':
      visitExpr(e.test, onExpr);
      visitExpr(e.consequent, onExpr);
      visitExpr(e.alternate, onExpr);
      return;
    case 'arrow':
      if (e.exprBody) visitExpr(e.exprBody, onExpr);
      else for (const st of e.body) visitStmt(st, onExpr);
      return;
    case 'call':
      visitExpr(e.callee, onExpr);
      for (const a of e.args) visitExpr(a, onExpr);
      return;
    case 'member':
      visitExpr(e.object, onExpr);
      return;
    case 'index':
      visitExpr(e.object, onExpr);
      visitExpr(e.index, onExpr);
      return;
    case 'array':
      for (const el of e.elements) visitExpr(el, onExpr);
      return;
    case 'object':
      for (const f of e.fields) visitExpr(f.value, onExpr);
      return;
    case 'assign':
      visitExpr(e.target, onExpr);
      visitExpr(e.value, onExpr);
      return;
  }
}

function visitStmt(s: Stmt, onExpr: (e: Expr) => void): void {
  switch (s.kind) {
    case 'let':
      if (s.init) visitExpr(s.init, onExpr);
      return;
    case 'expr':
      visitExpr(s.expr, onExpr);
      return;
    case 'block':
      for (const st of s.body) visitStmt(st, onExpr);
      return;
    case 'if':
      visitExpr(s.test, onExpr);
      visitStmt(s.consequent, onExpr);
      if (s.alternate) visitStmt(s.alternate, onExpr);
      return;
    case 'switch':
      visitExpr(s.disc, onExpr);
      for (const c of s.cases) {
        if (c.test) visitExpr(c.test, onExpr);
        for (const st of c.body) visitStmt(st, onExpr);
      }
      return;
    case 'dowhile':
      visitStmt(s.body, onExpr);
      visitExpr(s.test, onExpr);
      return;
    case 'throw':
      visitExpr(s.value, onExpr);
      return;
    case 'try':
      for (const st of s.body) visitStmt(st, onExpr);
      for (const st of s.catchBody) visitStmt(st, onExpr);
      return;
    case 'while':
      visitExpr(s.test, onExpr);
      visitStmt(s.body, onExpr);
      return;
    case 'for':
      if (s.init) {
        if (s.init.kind === 'let') visitStmt(s.init, onExpr);
        else visitExpr(s.init.expr, onExpr);
      }
      if (s.test) visitExpr(s.test, onExpr);
      if (s.update) visitExpr(s.update, onExpr);
      visitStmt(s.body, onExpr);
      return;
    case 'forof':
      visitExpr(s.iterable, onExpr);
      visitStmt(s.body, onExpr);
      return;
    case 'return':
      if (s.value) visitExpr(s.value, onExpr);
      return;
    case 'break': case 'continue': case 'func':
      return;
  }
}

interface LoopCtx {
  kind: 'while' | 'for' | 'forof' | 'switch';
  updateCode?: string;
}

interface ServerCbCtx {
  retVar: string;
  retType: Type;
  nest: number;
}

interface TemplateEntry {
  fnName: string;
  tpl: TplProgram;
}

const BASE_RUNTIME = `
struct BswUpload {
    name: str
    filename: str
    ctype: str
    data: Vec<u8>
}

struct BswCtx {
    method: str
    path: str
    query: str
    headers: str
    body: str
    body_bytes: Vec<u8>
    uploads: Vec<BswUpload>
    pnames: Vec<str>
    pvalues: Vec<str>
    status: i64
    ctype: str
    extra: str
    out_body: str
    out_bytes: Vec<u8>
    has_bytes: bool
    responded: bool
    close: bool
    fault: str
    allow: str
    sid: str
}

priv fn bsw_ctx_new() -> BswCtx {
    BswCtx { method: "", path: "", query: "", headers: "", body: "", body_bytes: Vec.new<u8>(), uploads: Vec.new<BswUpload>(), pnames: Vec.new<str>(), pvalues: Vec.new<str>(), status: 200i64, ctype: "text/plain; charset=utf-8", extra: "", out_body: "", out_bytes: Vec.new<u8>(), has_bytes: false, responded: false, close: false, fault: "", allow: "", sid: "" }
}

priv fn bsw_html_escape(s: str) -> str {
    let out = s.replace("&", "&amp;")
    out = out.replace("<", "&lt;")
    out = out.replace(">", "&gt;")
    out = out.replace("\\"", "&quot;")
    out = out.replace("'", "&#39;")
    out
}

priv fn bsw_hex_val(b: u8) -> u8 {
    if b >= '0' && b <= '9' { return b - '0' }
    if b >= 'a' && b <= 'f' { return b - 'a' + 10u8 }
    if b >= 'A' && b <= 'F' { return b - 'A' + 10u8 }
    0u8
}

priv fn bsw_url_decode(s: str) -> str {
    let out = std.bytes.Bytes.new()
    let i = 0u64
    let n = s.len()
    while i < n {
        let b = s.byte(i)
        if b == '%' && i + 2u64 < n {
            let hi = bsw_hex_val(s.byte(i + 1u64))
            let lo = bsw_hex_val(s.byte(i + 2u64))
            out.push_byte(hi * 16u8 + lo)
            i += 3u64
        } else if b == '+' {
            out.push_byte(' ')
            i += 1u64
        } else {
            out.push_byte(b)
            i += 1u64
        }
    }
    out.to_str() ?? ""
}

priv fn bsw_query(qs: str, name: str) -> str {
    let parts = qs.split("&")
    let i = 0u64
    while i < parts.len() {
        let part = parts[i].clone()
        if part.len() > 0u64 {
            let key = part.clone()
            let val = ""
            if part.contains("=") {
                let idx = part.find("=") ?? 0u64
                key = part[0u64..idx].clone()
                val = part[(idx + 1u64)..part.len()].clone()
            }
            if bsw_url_decode(key) == name {
                return bsw_url_decode(val)
            }
        }
        i += 1u64
    }
    ""
}

priv fn bsw_lower(s: str) -> str {
    let out = std.bytes.Bytes.new()
    let i = 0u64
    let n = s.len()
    while i < n {
        let b = s.byte(i)
        if b >= 'A' && b <= 'Z' {
            out.push_byte(b + 32u8)
        } else {
            out.push_byte(b)
        }
        i += 1u64
    }
    out.to_str() ?? ""
}

priv fn bsw_header(headers: str, name: str) -> str {
    let want = bsw_lower(name)
    let lines = headers.split("\\r\\n")
    let i = 0u64
    while i < lines.len() {
        let line = lines[i].clone()
        if line.contains(":") {
            let idx = line.find(":") ?? 0u64
            let key = bsw_lower(line[0u64..idx].trim())
            if key == want {
                return line[(idx + 1u64)..line.len()].trim().clone()
            }
        }
        i += 1u64
    }
    ""
}

priv fn bsw_content_length(head: str) -> u64 {
    let v = bsw_header(head, "content-length")
    if v.len() == 0u64 { return 0u64 }
    let n = std.num.parse_i64(v.trim()) ?? 0i64
    if n <= 0i64 { return 0u64 }
    n.to_u64()
}

priv fn bsw_find_bytes(hay: [u8], needle: [u8], from: u64) -> i64 {
    let n = needle.len()
    if n == 0u64 || hay.len() < n || from > hay.len() { return -1i64 }
    let i = from
    let found = -1i64
    while found < 0i64 && i + n <= hay.len() {
        let j = 0u64
        let matched = true
        while j < n {
            if hay[i + j] != needle[j] {
                matched = false
                break
            }
            j += 1u64
        }
        if matched {
            found = i.to_i64()
        } else {
            i += 1u64
        }
    }
    found
}

priv fn bsw_find_crlfcrlf(bytes: [u8]) -> u64 {
    let i = 0u64
    while i + 4u64 <= bytes.len() {
        if bytes[i] == 13u8 && bytes[i + 1u64] == 10u8 && bytes[i + 2u64] == 13u8 && bytes[i + 3u64] == 10u8 {
            return i + 4u64
        }
        i += 1u64
    }
    0u64
}

priv fn bsw_fault(mut rq: BswCtx, msg: str) {
    if rq.fault.len() == 0u64 { rq.fault = msg.clone() }
}

priv fn bsw_idx_fault<T: std.Clone>(mut rq: BswCtx, d: T) -> T {
    bsw_fault(mut rq, "index out of range")
    d.clone()
}

priv fn bsw_idx_or<T: std.Clone>(mut rq: BswCtx, v: Vec<T>, i: i64, d: T) -> T {
    if i < 0i64 || i.to_u64() >= v.len() {
        bsw_fault(mut rq, "index out of range")
        return d.clone()
    }
    v[i.to_u64()].clone()
}

priv fn bsw_div(a: i64, b: i64, mut rq: BswCtx) -> i64 {
    if b == 0i64 {
        bsw_fault(mut rq, "division by zero")
        return 0i64
    }
    let minv = (0i64 - 9223372036854775807i64) - 1i64
    if a == minv && b == 0i64 - 1i64 {
        bsw_fault(mut rq, "division overflow")
        return 0i64
    }
    a / b
}

priv fn bsw_mod(a: i64, b: i64, mut rq: BswCtx) -> i64 {
    if b == 0i64 {
        bsw_fault(mut rq, "division by zero")
        return 0i64
    }
    let minv = (0i64 - 9223372036854775807i64) - 1i64
    if a == minv && b == 0i64 - 1i64 {
        bsw_fault(mut rq, "division overflow")
        return 0i64
    }
    a % b
}

priv fn bsw_stopping(state: view std.sync.Shared<std.sync.Mutex<BsState>>) -> bool {
    std.sync.Shared.with_mutex<BsState, bool>(state, { mut s: BsState => s.bw_stop })
}

priv fn bsw_wait_readable(mut poller: std.sys.Poller, deadline_ns: i64, state: view std.sync.Shared<std.sync.Mutex<BsState>>) -> bool needs { std.sys.Clock, std.sys.Poll } {
    let events: Vec<std.sys.PollEvent> = Vec.with_capacity(4)
    let ready = false
    let stop = false
    while !ready && !stop {
        let now = std.time.wall_ns()
        if now >= deadline_ns {
            stop = true
        } else {
            let slice_ns = deadline_ns - now
            if slice_ns > 100000000i64 { slice_ns = 100000000i64 }
            events.clear()
            let n = std.sys.Poll.wait(mut poller, mut events, .Some(slice_ns.to_u64())) ?? 0u64
            if n > 0u64 {
                ready = true
            } else if bsw_stopping(state) {
                stop = true
            }
        }
    }
    ready
}

priv fn bsw_read_http(client: std.os.Fd, mut poller: std.sys.Poller, state: view std.sync.Shared<std.sync.Mutex<BsState>>, read_ns: u64, limit: u64) -> (Vec<u8>, u8) needs { std.sys.Net, std.sys.Clock, std.sys.Poll } {
    let deadline = std.time.wall_ns() + read_ns.to_i64()
    let buf = std.bytes.Bytes.with_capacity(4096)
    let head_end = 0u64
    let target = 0u64
    let status = 0u8
    let stop = false
    while !stop {
        if !bsw_wait_readable(mut poller, deadline, state) {
            status = 1u8
            stop = true
        } else {
            let n = std.sys.Net.recv_upto(client, mut buf, 65536u64) ?? 0u64
            if n == 0u64 {
                status = 1u8
                stop = true
            } else {
                if head_end == 0u64 {
                    head_end = bsw_find_crlfcrlf(buf.view_of())
                    if head_end > 0u64 {
                        let head = std.text.from_utf8_lossy(buf.view_of()[0u64..head_end])
                        target = head_end + bsw_content_length(head)
                        if target > limit {
                            status = 2u8
                            stop = true
                        }
                    }
                }
                if status == 0u8 {
                    if buf.len() > limit {
                        status = 2u8
                        stop = true
                    } else if head_end > 0u64 && buf.len() >= target {
                        stop = true
                    }
                }
            }
        }
    }
    if status != 0u8 { return (Vec.new<u8>(), status) }
    if head_end == 0u64 || buf.len() < target { return (Vec.new<u8>(), 1u8) }
    let data = buf.view_of()[0u64..target].to_vec()
    (data, 0u8)
}

priv fn bsw_disposition_param(hdr: str, key: str) -> str {
    let want = std.text.concat(key, "=\\"")
    let lines = hdr.split("\\r\\n")
    let found = ""
    let i = 0u64
    while i < lines.len() && found.len() == 0u64 {
        let line = lines[i].clone()
        if bsw_lower(line.clone()).starts_with("content-disposition") && line.contains(want.clone()) {
            let s = (line.find(want.clone()) ?? 0u64) + want.len()
            let rest = line[s..line.len()].clone()
            if rest.contains("\\"") {
                let e = rest.find("\\"") ?? rest.len()
                found = rest[0u64..e].clone()
            }
        }
        i += 1u64
    }
    found
}

priv fn bsw_parse_multipart(mut rq: BswCtx) {
    if rq.body_bytes.len() == 0u64 { return }
    let ct = bsw_header(rq.headers, "content-type")
    if !bsw_lower(ct.clone()).contains("multipart/form-data") { return }
    if !ct.contains("boundary=") { return }
    let bs = (ct.find("boundary=") ?? 0u64) + 9u64
    if bs > ct.len() { return }
    let rest = ct[bs..ct.len()].clone()
    let boundary = rest.clone()
    if rest.starts_with("\\"") {
        let inner = rest[1u64..rest.len()].clone()
        if inner.contains("\\"") {
            let e = inner.find("\\"") ?? inner.len()
            boundary = inner[0u64..e].clone()
        } else {
            boundary = inner.clone()
        }
    } else if rest.contains(";") {
        let e = rest.find(";") ?? rest.len()
        boundary = rest[0u64..e].clone().trim()
    }
    if boundary.len() == 0u64 { return }
    let dbuf = std.bytes.Bytes.new()
    dbuf.push_str("--")
    dbuf.push_str(boundary.clone())
    let delim = dbuf.into_vec()
    let cbuf = std.bytes.Bytes.new()
    cbuf.push_byte(13u8)
    cbuf.push_byte(10u8)
    cbuf.push_byte(13u8)
    cbuf.push_byte(10u8)
    let crlf4 = cbuf.into_vec()
    let body = rq.body_bytes.clone()
    let data = body.view_of()
    let dview = delim.view_of()
    let pos = bsw_find_bytes(data, dview, 0u64)
    while pos >= 0i64 {
        let p0 = pos.to_u64() + delim.len()
        if p0 + 2u64 > data.len() {
            pos = -1i64
        } else if data[p0] == '-' && data[p0 + 1u64] == '-' {
            pos = -1i64
        } else {
            let p = if data[p0] == 13u8 && data[p0 + 1u64] == 10u8 { p0 + 2u64 } else { p0 }
            let nxt = bsw_find_bytes(data, dview, p)
            if nxt < 0i64 {
                pos = -1i64
            } else {
                let nend = nxt.to_u64()
                let pend = if nend >= p + 2u64 && data[nend - 1u64] == 10u8 && data[nend - 2u64] == 13u8 { nend - 2u64 } else { nend }
                let hrel = bsw_find_bytes(data, crlf4.view_of(), p)
                if hrel >= 0i64 && hrel.to_u64() < pend {
                    let hb = hrel.to_u64()
                    let hdr = std.text.from_utf8_lossy(data[p..hb])
                    let bs2 = hb + 4u64
                    if bs2 <= pend {
                        let name = bsw_disposition_param(hdr.clone(), "name")
                        let filename = bsw_disposition_param(hdr.clone(), "filename")
                        let pctype = bsw_header(hdr.clone(), "content-type")
                        rq.uploads.push(BswUpload { name: name, filename: filename, ctype: pctype, data: data[bs2..pend].to_vec() })
                    }
                }
                pos = nxt
            }
        }
    }
}

priv fn bsw_try_accept(listener: std.os.Fd) -> std.Option<std.os.Fd> needs { std.sys.Net } {
    try {
        let c = std.sys.Net.accept(listener)?
        .Some(c)
    } catch {
        _ => .None,
    }
}

priv fn bsw_parse_request(full: [u8], mut rq: BswCtx) {
    let he = bsw_find_crlfcrlf(full)
    if he == 0u64 { return }
    let head = std.text.from_utf8_lossy(full[0u64..he])
    rq.headers = head.clone()
    if he < full.len() {
        rq.body_bytes = full[he..full.len()].to_vec()
        rq.body = std.text.from_utf8_lossy(rq.body_bytes.view_of())
    }
    let http10 = false
    let lines = head.split("\\r\\n")
    if lines.len() > 0u64 {
        let first = lines[0u64].clone()
        if first.ends_with("HTTP/1.0") { http10 = true }
        if first.contains(" ") {
            let sp1 = first.find(" ") ?? 0u64
            rq.method = first[0u64..sp1].clone()
            let after = first[(sp1 + 1u64)..first.len()].clone()
            let sp2 = after.find(" ") ?? after.len()
            let tgt = after[0u64..sp2].clone()
            if tgt.contains("?") {
                let qm = tgt.find("?") ?? 0u64
                rq.path = tgt[0u64..qm].clone()
                rq.query = tgt[(qm + 1u64)..tgt.len()].clone()
            } else {
                rq.path = tgt
            }
        }
    }
    let conn = bsw_lower(bsw_header(rq.headers, "connection"))
    if conn.contains("close") {
        rq.close = true
    } else if conn.contains("keep-alive") {
        rq.close = false
    } else {
        rq.close = http10
    }
    bsw_parse_multipart(mut rq)
}

priv fn bsw_upload_index(rq: BswCtx, name: str) -> i64 {
    let i = 0u64
    let found = -1i64
    while i < rq.uploads.len() && found < 0i64 {
        if rq.uploads[i].name == name { found = i.to_i64() }
        i += 1u64
    }
    found
}

priv fn bsw_req_file(rq: BswCtx, name: str) -> Vec<u8> {
    let idx = bsw_upload_index(rq, name)
    if idx < 0i64 { return Vec.new<u8>() }
    rq.uploads[idx.to_u64()].data.clone()
}

priv fn bsw_req_file_name(rq: BswCtx, name: str) -> str {
    let idx = bsw_upload_index(rq, name)
    if idx < 0i64 { return "" }
    rq.uploads[idx.to_u64()].filename.clone()
}

priv fn bsw_req_file_type(rq: BswCtx, name: str) -> str {
    let idx = bsw_upload_index(rq, name)
    if idx < 0i64 { return "" }
    rq.uploads[idx.to_u64()].ctype.clone()
}

priv fn bsw_req_form(rq: BswCtx, name: str) -> str {
    let idx = bsw_upload_index(rq, name)
    if idx >= 0i64 { return std.text.from_utf8_lossy(rq.uploads[idx.to_u64()].data.view_of()) }
    bsw_query(rq.body, name)
}

priv fn bsw_match_route(mut rq: BswCtx, pattern: str) -> bool {
    rq.pnames.clear()
    rq.pvalues.clear()
    let ps = pattern.split("/")
    let xs = rq.path.split("/")
    if ps.len() != xs.len() { return false }
    let i = 0u64
    while i < ps.len() {
        let p = ps[i].clone()
        let x = xs[i].clone()
        if p.len() >= 2u64 && p.starts_with("{") && p.ends_with("}") {
            rq.pnames.push(p[1u64..(p.len() - 1u64)].clone())
            rq.pvalues.push(bsw_url_decode(x))
        } else if p != x {
            return false
        }
        i += 1u64
    }
    true
}

priv fn bsw_route_matches(path: str, pattern: str) -> bool {
    let ps = pattern.split("/")
    let xs = path.split("/")
    if ps.len() != xs.len() { return false }
    let i = 0u64
    let ok = true
    while i < ps.len() && ok {
        let p = ps[i].clone()
        let x = xs[i].clone()
        if p.len() >= 2u64 && p.starts_with("{") && p.ends_with("}") {
            let _ = x
        } else if p != x {
            ok = false
        }
        i += 1u64
    }
    ok
}

priv fn bsw_allow_add(allow: str, method: str) -> str {
    if allow.len() == 0u64 { return method.clone() }
    if allow.contains(method.clone()) { return allow.clone() }
    std.text.concat(allow, ", \${method}")
}

priv fn bsw_req_param(rq: BswCtx, name: str) -> str {
    let i = 0u64
    while i < rq.pnames.len() {
        if rq.pnames[i] == name {
            return rq.pvalues[i].clone()
        }
        i += 1u64
    }
    ""
}

priv fn bsw_res_status(mut rq: BswCtx, code: i64) {
    rq.status = code
}

priv fn bsw_res_header(mut rq: BswCtx, name: str, value: str) {
    let cur = rq.extra.clone()
    rq.extra = std.text.concat(cur, "\${name}: \${value}\\r\\n")
}

priv fn bsw_res_html(mut rq: BswCtx, body: str) {
    rq.ctype = "text/html; charset=utf-8"
    rq.out_body = body.clone()
    rq.has_bytes = false
    rq.responded = true
}

priv fn bsw_res_text(mut rq: BswCtx, body: str) {
    rq.ctype = "text/plain; charset=utf-8"
    rq.out_body = body.clone()
    rq.has_bytes = false
    rq.responded = true
}

priv fn bsw_res_json(mut rq: BswCtx, body: str) {
    rq.ctype = "application/json; charset=utf-8"
    rq.out_body = body.clone()
    rq.has_bytes = false
    rq.responded = true
}

priv fn bsw_res_bytes(mut rq: BswCtx, ctype: str, data: Vec<u8>) {
    rq.ctype = ctype.clone()
    rq.out_bytes = data.clone()
    rq.has_bytes = true
    rq.responded = true
}

priv fn bsw_res_redirect(mut rq: BswCtx, url: str, code: i64) {
    rq.status = code
    rq.ctype = "text/plain; charset=utf-8"
    let cur = rq.extra.clone()
    rq.extra = std.text.concat(cur, "Location: \${url}\\r\\n")
    rq.has_bytes = false
    rq.responded = true
}

priv fn bsw_reason(code: i64) -> str {
    if code == 200i64 { return "OK" }
    if code == 201i64 { return "Created" }
    if code == 204i64 { return "No Content" }
    if code == 301i64 { return "Moved Permanently" }
    if code == 302i64 { return "Found" }
    if code == 303i64 { return "See Other" }
    if code == 304i64 { return "Not Modified" }
    if code == 400i64 { return "Bad Request" }
    if code == 401i64 { return "Unauthorized" }
    if code == 403i64 { return "Forbidden" }
    if code == 404i64 { return "Not Found" }
    if code == 405i64 { return "Method Not Allowed" }
    if code == 409i64 { return "Conflict" }
    if code == 413i64 { return "Payload Too Large" }
    if code == 422i64 { return "Unprocessable Content" }
    if code == 429i64 { return "Too Many Requests" }
    if code == 500i64 { return "Internal Server Error" }
    "OK"
}

priv fn bsw_build_response(rq: BswCtx, head_only: bool) -> Vec<u8> {
    let blen = if rq.has_bytes { rq.out_bytes.len() } else { rq.out_body.len() }
    let conn = if rq.close { "close" } else { "keep-alive" }
    let head = "HTTP/1.1 \${rq.status} \${bsw_reason(rq.status)}\\r\\nContent-Type: \${rq.ctype}\\r\\nContent-Length: \${blen}\\r\\n\${rq.extra}Connection: \${conn}\\r\\n\\r\\n"
    let out = std.bytes.Bytes.with_capacity(head.len() + blen + 8u64)
    out.push_str(head)
    if !head_only {
        if rq.has_bytes {
            out.push_bytes(rq.out_bytes.view_of())
        } else {
            out.push_str(rq.out_body.clone())
        }
    }
    out.into_vec()
}

priv fn bsw_log(msg: str) needs { std.sys.Stdio } {
    std.sys.Stdio.write_out("\${msg}\\n") ?? ()
}

`;

const STATIC_RUNTIME = `
priv fn bsw_mime(p: str) -> str {
    if p.ends_with(".html") || p.ends_with(".htm") { return "text/html; charset=utf-8" }
    if p.ends_with(".css") { return "text/css; charset=utf-8" }
    if p.ends_with(".js") || p.ends_with(".mjs") { return "text/javascript; charset=utf-8" }
    if p.ends_with(".json") { return "application/json; charset=utf-8" }
    if p.ends_with(".svg") { return "image/svg+xml" }
    if p.ends_with(".txt") { return "text/plain; charset=utf-8" }
    if p.ends_with(".xml") { return "application/xml; charset=utf-8" }
    if p.ends_with(".csv") { return "text/csv; charset=utf-8" }
    if p.ends_with(".png") { return "image/png" }
    if p.ends_with(".jpg") || p.ends_with(".jpeg") { return "image/jpeg" }
    if p.ends_with(".gif") { return "image/gif" }
    if p.ends_with(".webp") { return "image/webp" }
    if p.ends_with(".avif") { return "image/avif" }
    if p.ends_with(".ico") { return "image/x-icon" }
    if p.ends_with(".woff") { return "font/woff" }
    if p.ends_with(".woff2") { return "font/woff2" }
    if p.ends_with(".ttf") { return "font/ttf" }
    if p.ends_with(".otf") { return "font/otf" }
    if p.ends_with(".pdf") { return "application/pdf" }
    if p.ends_with(".wasm") { return "application/wasm" }
    if p.ends_with(".mp3") { return "audio/mpeg" }
    if p.ends_with(".mp4") { return "video/mp4" }
    if p.ends_with(".webm") { return "video/webm" }
    if p.ends_with(".ogg") { return "audio/ogg" }
    if p.ends_with(".wav") { return "audio/wav" }
    if p.ends_with(".zip") { return "application/zip" }
    "application/octet-stream"
}

priv fn bsw_serve_static(mut rq: BswCtx, prefix: str, dir: str) needs { std.sys.Fs } {
    if rq.method != "GET" && rq.method != "HEAD" { return }
    if !rq.path.starts_with(prefix) { return }
    if rq.path.len() <= prefix.len() { return }
    let mut_rel = rq.path[prefix.len()..rq.path.len()].clone()
    let rel = if mut_rel.starts_with("/") { mut_rel[(1u64)..mut_rel.len()].clone() } else { mut_rel.clone() }
    if rel.len() == 0u64 { return }
    if rel.contains("..") { return }
    let file = std.path.join(dir, rel)
    if !(std.sys.Fs.exists(file) ?? false) { return }
    let data: Vec<u8> = std.sys.Fs.read(file) ?? Vec.new<u8>()
    rq.ctype = bsw_mime(file)
    rq.out_bytes = data
    rq.has_bytes = true
    rq.responded = true
}

`;

const JSON_COOKIE_RUNTIME = `priv fn bsw_cookie(headers: str, name: str) -> str {
    let raw = bsw_header(headers, "cookie")
    if raw.len() == 0u64 { return "" }
    let parts = raw.split(";")
    let i = 0u64
    while i < parts.len() {
        let part = parts[i].trim()
        if part.contains("=") {
            let idx = part.find("=") ?? 0u64
            let key = part[0u64..idx].trim()
            if key == name {
                return bsw_url_decode(part[(idx + 1u64)..part.len()].trim().clone())
            }
        }
        i += 1u64
    }
    ""
}

priv fn bsw_res_cookie(mut rq: BswCtx, name: str, value: str) {
    bsw_res_cookie_opts(mut rq, name, value, false, true, "Lax", 0i64 - 1i64, "/")
}

priv fn bsw_res_cookie_opts(mut rq: BswCtx, name: str, value: str, secure: bool, http_only: bool, same_site: str, max_age: i64, path: str) {
    let line = "Set-Cookie: \${name}=\${value}; Path=\${path}"
    if max_age >= 0i64 {
        line = std.text.concat(line, "; Max-Age=\${max_age}")
    }
    if http_only {
        line = std.text.concat(line, "; HttpOnly")
    }
    if secure {
        line = std.text.concat(line, "; Secure")
    }
    if same_site.len() > 0u64 {
        line = std.text.concat(line, "; SameSite=\${same_site}")
    }
    let cur = rq.extra.clone()
    rq.extra = std.text.concat(cur, "\${line}\\r\\n")
}

priv fn bsw_res_clear_cookie(mut rq: BswCtx, name: str) {
    let cur = rq.extra.clone()
    rq.extra = std.text.concat(cur, "Set-Cookie: \${name}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax\\r\\n")
}

priv fn bsw_json_ws(s: str, i: u64) -> u64 {
    let k = i
    while k < s.len() {
        let b = s.byte(k)
        if b == ' ' || b == '\\t' || b == '\\n' || b == '\\r' {
            k += 1u64
        } else {
            break
        }
    }
    k
}

priv fn bsw_hex4(s: str, i: u64) -> u64 {
    let v = 0u64
    let k = i
    let end = if i + 4u64 <= s.len() { i + 4u64 } else { s.len() }
    while k < end {
        let b = s.byte(k)
        let d = 0u64
        if b >= '0' && b <= '9' {
            d = (b - '0').to_u64()
        } else if b >= 'a' && b <= 'f' {
            d = (b - 'a').to_u64() + 10u64
        } else if b >= 'A' && b <= 'F' {
            d = (b - 'A').to_u64() + 10u64
        }
        v = v * 16u64 + d
        k += 1u64
    }
    v
}

priv fn bsw_json_read_string(s: str, i: u64) -> (str, u64) {
    if i >= s.len() || s.byte(i) != '"' { return ("", i) }
    let out = std.bytes.Bytes.new()
    let k = i + 1u64
    let n = s.len()
    while k < n {
        let b = s.byte(k)
        if b == '"' {
            return (out.to_str() ?? "", k + 1u64)
        }
        if b == '\\\\' && k + 1u64 < n {
            let e = s.byte(k + 1u64)
            if e == '"' {
                out.push_byte('"')
                k += 2u64
            } else if e == '\\\\' {
                out.push_byte('\\\\')
                k += 2u64
            } else if e == '/' {
                out.push_byte('/')
                k += 2u64
            } else if e == 'n' {
                out.push_byte('\\n')
                k += 2u64
            } else if e == 'r' {
                out.push_byte('\\r')
                k += 2u64
            } else if e == 't' {
                out.push_byte('\\t')
                k += 2u64
            } else if e == 'b' {
                out.push_byte(8u8)
                k += 2u64
            } else if e == 'f' {
                out.push_byte(12u8)
                k += 2u64
            } else if e == 'u' && k + 5u64 < n {
                let cp = bsw_hex4(s, k + 2u64)
                k += 6u64
                if cp < 128u64 {
                    out.push_byte(cp.to_u8())
                } else if cp < 2048u64 {
                    out.push_byte((192u64 + (cp / 64u64)).to_u8())
                    out.push_byte((128u64 + (cp % 64u64)).to_u8())
                } else {
                    out.push_byte((224u64 + (cp / 4096u64)).to_u8())
                    out.push_byte((128u64 + ((cp / 64u64) % 64u64)).to_u8())
                    out.push_byte((128u64 + (cp % 64u64)).to_u8())
                }
            } else {
                out.push_byte(e)
                k += 2u64
            }
        } else {
            out.push_byte(b)
            k += 1u64
        }
    }
    ("", i)
}

priv fn bsw_json_skip_value(s: str, i: u64) -> u64 {
    let k = bsw_json_ws(s, i)
    if k >= s.len() { return k }
    let b = s.byte(k)
    if b == '"' {
        return bsw_json_read_string(s, k).1
    }
    if b == '{' || b == '[' {
        let depth = 0i64
        while k < s.len() {
            let c = s.byte(k)
            if c == '"' {
                k = bsw_json_read_string(s, k).1
            } else {
                if c == '{' || c == '[' { depth += 1i64 }
                if c == '}' || c == ']' { depth -= 1i64 }
                k += 1u64
                if depth == 0i64 { break }
            }
        }
        return k
    }
    while k < s.len() {
        let c = s.byte(k)
        if c == ',' || c == '}' || c == ']' || c == ' ' || c == '\\t' || c == '\\n' || c == '\\r' {
            break
        }
        k += 1u64
    }
    k
}

priv fn bsw_json_member_start(s: str, obj_start: u64, name: str) -> u64 {
    let n = s.len()
    let j = bsw_json_ws(s, obj_start + 1u64)
    while j < n {
        if s.byte(j) == '}' { return 0u64 }
        if s.byte(j) != '"' { return 0u64 }
        let key = bsw_json_read_string(s, j).0
        j = bsw_json_ws(s, bsw_json_read_string(s, j).1)
        if j >= n || s.byte(j) != ':' { return 0u64 }
        j = bsw_json_ws(s, j + 1u64)
        if key == name { return j }
        j = bsw_json_ws(s, bsw_json_skip_value(s, j))
        if j < n && s.byte(j) == ',' {
            j = bsw_json_ws(s, j + 1u64)
        } else {
            return 0u64
        }
    }
    0u64
}

priv fn bsw_json_index_start(s: str, arr_start: u64, idx: u64) -> u64 {
    let n = s.len()
    let j = bsw_json_ws(s, arr_start + 1u64)
    let cur = 0u64
    while j < n {
        if s.byte(j) == ']' { return 0u64 }
        if cur == idx { return j }
        j = bsw_json_ws(s, bsw_json_skip_value(s, j))
        if j < n && s.byte(j) == ',' {
            j = bsw_json_ws(s, j + 1u64)
            cur += 1u64
        } else {
            return 0u64
        }
    }
    0u64
}

priv fn bsw_json_path(body: str, path: str) -> str {
    let segs = path.split(".")
    let i = bsw_json_ws(body, 0u64)
    let k = 0u64
    while k < segs.len() {
        let seg = segs[k].clone()
        if i >= body.len() { return "" }
        let c = body.byte(i)
        if c == '{' {
            let start = bsw_json_member_start(body, i, seg)
            if start == 0u64 { return "" }
            i = start
        } else if c == '[' {
            let idx = try { std.num.parse_u64(seg)? } catch { std.Malformed { .. } => 999999999u64, std.Overflow { .. } => 999999999u64 }
            let start = bsw_json_index_start(body, i, idx)
            if start == 0u64 { return "" }
            i = start
        } else {
            return ""
        }
        k += 1u64
    }
    if i >= body.len() { return "" }
    if body.byte(i) == '"' {
        return bsw_json_read_string(body, i).0
    }
    let vend = bsw_json_skip_value(body, i)
    body[i..vend].clone().trim()
}
`;

const SESSION_FILE_RUNTIME = `
priv fn bsw_hex_digit_s(v: u8) -> u8 {
    if v < 10u8 { return '0' + v }
    'a' + (v - 10u8)
}

priv fn bsw_hex_of(bs: [u8]) -> str {
    let out = std.bytes.Bytes.new()
    let i = 0u64
    while i < bs.len() {
        let b = bs[i]
        out.push_byte(bsw_hex_digit_s(b / 16u8))
        out.push_byte(bsw_hex_digit_s(b % 16u8))
        i += 1u64
    }
    out.to_str() ?? ""
}

priv fn bsw_random_hex(n: u64) -> str needs { std.sys.Random } {
    let bs = std.sys.Random.bytes(n) ?? Vec.new<u8>()
    bsw_hex_of(bs.view_of())
}

priv fn bsw_now_s() -> i64 needs { std.sys.Clock } {
    std.time.wall_ns() / 1000000000i64
}

priv fn bsw_ct_eq_str(a: str, b: str) -> bool {
    if a.len() != b.len() { return false }
    let ab: [u8] = a
    let bb: [u8] = b
    std.crypto.ct_eq(ab, bb)
}

priv fn bsw_env_os(name: str) -> str needs { std.sys.Env } {
    std.sys.Env.var(name) ?? ""
}

priv fn bsw_env(st: BsState, name: str) -> str {
    st.bw_env.lookup(name.clone()) ?? ""
}

priv fn bsw_env_snapshot() -> Map<str, str> needs { std.sys.Env } {
    let m: Map<str, str> = Map.new()
    let vs = std.sys.Env.vars()
    let i = 0u64
    while i < vs.len() {
        let kv = vs[i].clone()
        m.insert(kv.0.clone(), kv.1.clone())
        i += 1u64
    }
    m
}

priv fn bsw_logging() -> bool needs { std.sys.Env } {
    let v = bsw_lower(bsw_env_os("LOG_REQUESTS"))
    v == "1" || v == "true" || v == "yes" || v == "on"
}

priv fn bsw_session_ttl() -> i64 needs { std.sys.Env } {
    let v = bsw_env_os("SESSION_TTL_SECONDS")
    if v.len() == 0u64 { return 86400i64 }
    let n = std.num.parse_i64(v.trim()) ?? 0i64
    if n <= 0i64 { return 86400i64 }
    n
}

priv fn bsw_env_u64(name: str, fallback: u64) -> u64 needs { std.sys.Env } {
    let v = bsw_env_os(name)
    if v.len() == 0u64 { return fallback }
    let n = std.num.parse_i64(v.trim()) ?? 0i64
    if n <= 0i64 { return fallback }
    n.to_u64()
}

priv fn bsw_port_of(n: i64) -> u16 {
    if n <= 0i64 || n > 65535i64 { return 8080u16 }
    n.to_u16()
}

priv fn bsw_str_map_keys(m: Map<str, str>) -> Vec<str> {
    let src = m.keys_view()
    let keys = Vec.new<str>()
    let i = 0u64
    while i < src.len() {
        keys.push(src[i].clone())
        i += 1u64
    }
    keys
}

priv fn bsw_i64_map_keys(m: Map<str, i64>) -> Vec<str> {
    let src = m.keys_view()
    let keys = Vec.new<str>()
    let i = 0u64
    while i < src.len() {
        keys.push(src[i].clone())
        i += 1u64
    }
    keys
}

priv fn bsw_cookie_sig(secret: str, sid: str, exp: i64) -> str {
    let kb: [u8] = secret
    let data = std.bytes.Bytes.new()
    data.push_str(sid.clone())
    data.push_str("|")
    data.push_str("\${exp}")
    let mac = std.crypto.hmac_sha256(kb, data.view_of())
    bsw_hex_of(mac)
}

priv fn bsw_cookie_valid(rq: BswCtx, st: BsState) -> (str, bool) needs { std.sys.Clock } {
    let raw = bsw_cookie(rq.headers, "BSSID")
    if raw.len() == 0u64 { return ("", false) }
    let parts = raw.split(".")
    if parts.len() != 3u64 { return ("", false) }
    let sid = parts[0u64].clone()
    let exps = parts[1u64].clone()
    let sig = parts[2u64].clone()
    if sid.len() != 32u64 || sig.len() != 64u64 { return ("", false) }
    let exp = std.num.parse_i64(exps.trim()) ?? 0i64
    if exp <= bsw_now_s() { return ("", false) }
    let want = bsw_cookie_sig(st.bw_secret.clone(), sid.clone(), exp)
    if !bsw_ct_eq_str(sig, want) { return ("", false) }
    (sid, true)
}

priv fn bsw_session_gc(mut st: BsState) needs { std.sys.Clock } {
    let now = bsw_now_s()
    let sids = bsw_i64_map_keys(st.bw_sess_exp)
    let a = 0u64
    while a < sids.len() {
        let sid = sids[a].clone()
        let exp = st.bw_sess_exp.lookup(sid.clone()) ?? 0i64
        if exp <= now {
            let _ = st.bw_sess_exp.remove(sid.clone())
            let prefix = std.text.concat(sid.clone(), "|")
            let keys = bsw_str_map_keys(st.bw_sessions)
            let k = 0u64
            while k < keys.len() {
                let key = keys[k].clone()
                if key.starts_with(prefix.clone()) {
                    let _ = st.bw_sessions.remove(key)
                }
                k += 1u64
            }
        }
        a += 1u64
    }
}

priv fn bsw_session_get(rq: BswCtx, st: BsState, key: str) -> str needs { std.sys.Clock } {
    let sid = rq.sid.clone()
    if sid.len() == 0u64 {
        let cv = bsw_cookie_valid(rq, st)
        let (s0, ok): (str, bool) = cv
        if !ok { return "" }
        sid = s0
    }
    st.bw_sessions.lookup("\${sid}|\${key}") ?? ""
}

priv fn bsw_session_set(mut rq: BswCtx, mut st: BsState, key: str, value: str) needs { std.sys.Clock, std.sys.Random } {
    let exp = bsw_now_s() + st.bw_session_ttl
    let sid = rq.sid.clone()
    if sid.len() == 0u64 {
        let cv = bsw_cookie_valid(rq, st)
        let (sid0, ok0): (str, bool) = cv
        sid = if ok0 { sid0.clone() } else { bsw_random_hex(16u64) }
    }
    rq.sid = sid.clone()
    let sig = bsw_cookie_sig(st.bw_secret.clone(), sid.clone(), exp)
    let cur = rq.extra.clone()
    rq.extra = std.text.concat(cur, "Set-Cookie: BSSID=\${sid}.\${exp}.\${sig}; Path=/; HttpOnly; SameSite=Lax\\r\\n")
    st.bw_sess_exp.insert(sid.clone(), exp)
    st.bw_sessions.insert("\${sid}|\${key}", value.clone())
    st.bw_sess_writes = st.bw_sess_writes + 1i64
    if st.bw_sess_writes % 128i64 == 0i64 {
        bsw_session_gc(mut st)
    }
}

priv fn bsw_session_destroy(mut rq: BswCtx, mut st: BsState) needs { std.sys.Clock } {
    let sid = rq.sid.clone()
    if sid.len() == 0u64 {
        let cv = bsw_cookie_valid(rq, st)
        let (s0, ok0): (str, bool) = cv
        if ok0 { sid = s0.clone() }
    }
    rq.sid = ""
    if sid.len() > 0u64 {
        let _ = st.bw_sess_exp.remove(sid.clone())
        let prefix = std.text.concat(sid.clone(), "|")
        let keys = bsw_str_map_keys(st.bw_sessions)
        let k = 0u64
        while k < keys.len() {
            let key = keys[k].clone()
            if key.starts_with(prefix.clone()) {
                let _ = st.bw_sessions.remove(key)
            }
            k += 1u64
        }
    }
    let cur = rq.extra.clone()
    rq.extra = std.text.concat(cur, "Set-Cookie: BSSID=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax\\r\\n")
}

priv fn bsw_csrf_token(mut rq: BswCtx, mut st: BsState) -> str needs { std.sys.Clock, std.sys.Random } {
    let tok = bsw_session_get(rq, st, "_csrf")
    if tok.len() > 0u64 { return tok }
    let fresh = bsw_random_hex(16u64)
    bsw_session_set(mut rq, mut st, "_csrf", fresh.clone())
    fresh
}

priv fn bsw_csrf_check(rq: BswCtx, st: BsState, token: str) -> bool needs { std.sys.Clock } {
    let want = bsw_session_get(rq, st, "_csrf")
    if want.len() == 0u64 { return false }
    bsw_ct_eq_str(token.clone(), want)
}

priv fn bsw_pw_hash(pw: str) -> str needs { std.sys.Random } {
    let salt = std.sys.Random.bytes(16u64) ?? Vec.filled(16u64, 7u8)
    let pwb: [u8] = pw
    let sp = std.crypto.ScryptParams.interactive()
    let out: Vec<u8> = try {
        let o = std.crypto.scrypt(pwb, salt.view_of(), sp, 32u64)?
        o
    } catch {
        _ => Vec.new<u8>(),
    }
    let sep = "$"
    "scrypt$15$8$1\${sep}\${bsw_hex_of(salt.view_of())}\${sep}\${bsw_hex_of(out.view_of())}"
}

priv fn bsw_pw_verify(pw: str, stored: str) -> bool {
    let parts = stored.split("$")
    if parts.len() != 6u64 { return false }
    if parts[0u64] != "scrypt" { return false }
    let logn = std.num.parse_i64(parts[1u64].trim()) ?? 0i64
    let rr = std.num.parse_i64(parts[2u64].trim()) ?? 0i64
    let pp = std.num.parse_i64(parts[3u64].trim()) ?? 0i64
    if logn < 4i64 || logn > 20i64 || rr < 1i64 || rr > 32i64 || pp < 1i64 || pp > 16i64 { return false }
    let salt: Vec<u8> = try { std.text.from_hex(parts[4u64].clone())? } catch { _ => Vec.new<u8>() }
    let want: Vec<u8> = try { std.text.from_hex(parts[5u64].clone())? } catch { _ => Vec.new<u8>() }
    if salt.len() == 0u64 || want.len() == 0u64 || want.len() > 64u64 { return false }
    let pwb: [u8] = pw
    let got: Vec<u8> = try {
        let sp = std.crypto.ScryptParams.new(logn.to_u8(), rr.to_u32(), pp.to_u32())?
        let o = std.crypto.scrypt(pwb, salt.view_of(), sp, want.len())?
        o
    } catch {
        _ => Vec.new<u8>(),
    }
    if got.len() != want.len() { return false }
    std.crypto.ct_eq(got.view_of(), want.view_of())
}

priv fn bsw_bytes_from_text(s: str) -> Vec<u8> {
    let sb: [u8] = s
    sb.to_vec()
}

priv fn bsw_bytes_to_text(b: Vec<u8>) -> str {
    std.text.from_utf8_lossy(b.view_of())
}

priv fn bsw_bytes_at(b: Vec<u8>, i: i64) -> i64 {
    if i < 0i64 || i.to_u64() >= b.len() { return -1i64 }
    b[i.to_u64()].to_i64()
}

priv fn bsw_bytes_base64(b: Vec<u8>) -> str {
    std.enc.base64_str(b.view_of(), std.enc.Base64.Standard)
}

priv fn bsw_file_read(path: str, fallback: str) -> str needs { std.sys.Fs } {
    std.sys.Fs.read_text(path) ?? fallback.clone()
}

priv fn bsw_file_write(path: str, text: str) needs { std.sys.Fs } {
    let _ = std.sys.write_text(path, text) ?? ()
}

priv fn bsw_file_read_bytes(path: str) -> Vec<u8> needs { std.sys.Fs } {
    std.sys.Fs.read(path) ?? Vec.new<u8>()
}

priv fn bsw_file_write_bytes(path: str, data: Vec<u8>) -> bool needs { std.sys.Fs } {
    let ok = try {
        std.sys.Fs.write(path, data)?
        true
    } catch {
        _ => false,
    }
    ok
}

`;

const DB_RUNTIME = `priv fn bsw_db_exec(sql_text: str, params: [str]) -> i64 needs { sql.Db } {
    let vals = Vec.new<sql.Val>()
    for p in params {
        vals.push(sql.text(p))
    }
    try {
        sql.exec(sql_text, vals.view_of())?
    } catch {
        _ => 0i64 - 1i64,
    }
}

priv fn bsw_db_script(sql_text: str) -> bool needs { sql.Db } {
    try {
        let _ = sql.exec_script(sql_text)?
        true
    } catch {
        _ => false,
    }
}
`;

class ServerGenerator {
  res: CheckResult;
  globals = new Map<Decl, { init?: Expr; stmt: Stmt & { kind: 'let' } }>();
  stateFns = new Map<FnInfo, boolean>();
  ctxFns = new Map<FnInfo, boolean>();
  stdioFns = new Map<FnInfo, boolean>();
  fsFns = new Map<FnInfo, boolean>();
  randFns = new Map<FnInfo, boolean>();
  dbFns = new Map<FnInfo, boolean>();
  faultFns = new Map<FnInfo, boolean>();
  topLevelFs = false;
  topLevelRand = false;
  topLevelDb = false;
  topLevelFault = false;
  dbPath: string | null = null;
  dbRows = new Map<ObjectInfo, string>();
  dbHelpers: { name: string; rowName: string; obj: ObjectInfo }[] = [];
  dbCallHelpers = new Map<Expr, string>();
  routes: RouteInfo[] = [];
  statics: { prefix: string; dir: string }[] = [];
  portExpr: Expr | null = null;
  templates: TemplateEntry[] = [];
  tplNames = new Map<TplProgram, string>();
  needJsonString = false;
  initStmts: Stmt[] = [];
  topLevelStdio = false;

  body: string[] = [];
  indent = 0;
  loops: LoopCtx[] = [];
  /** True while emitting code inside a function/init body where `mut rq` is available for fault guards. */
  rqAvailable = false;
  tmpCounter = 0;
  effects: BloodEffects;
  jsonEncoders = new BloodJsonEncoders();
  cbStack: ServerCbCtx[] = [];
  narrowVars = new Map<number, string>();
  needLib = false;
  curFnReturn: Type | null = null;

  constructor(res: CheckResult) {
    this.res = res;
    this.effects = analyzeEffects(res);
  }

  useLib(): void {
    this.needLib = true;
    this.needJsonString = true;
  }

  fresh(prefix: string): string {
    return `__bs_${prefix}${++this.tmpCounter}`;
  }

  fail(pos: { line: number; col: number }, message: string): never {
    throw new CompileError([{ line: pos.line, col: pos.col, message }]);
  }

  line(text: string): void {
    this.body.push('    '.repeat(this.indent) + text);
  }

  blank(): void {
    if (this.body.length > 0 && this.body[this.body.length - 1] !== '') this.body.push('');
  }

  run(): ServerOutput {
    this.collectGlobals();
    this.analyzeFunctions();
    this.collectServerStatements();

    // templates functions first
    for (const t of this.templates) this.emitTemplateFn(t);

    for (const fn of this.res.fns) this.emitFunction(fn);
    this.emitDispatch();
    this.emitHandleLocked();
    this.emitInit();
    this.emitServeClient();
    this.emitWorkerLoop();
    this.emitMain();

    const out: string[] = [];
    out.push('// Generated by BloodScript v0.1 (server mode via Blood). Do not edit by hand.');
    out.push('namespace bs_script');
    out.push('');
    out.push(...this.stateStructLines());
    out.push('');
    for (const obj of this.res.objects) {
      out.push(`priv struct ${obj.name} {`);
      for (const f of obj.fields) out.push(`    ${fieldBlood(f.name)}: ${bloodType(f.type)}`);
      out.push('}');
      out.push('');
    }
    out.push(BASE_RUNTIME);
    out.push(JSON_COOKIE_RUNTIME);
    out.push(SESSION_FILE_RUNTIME);
    if (this.needJsonString) out.push(...JSON_STRING_HELPER, '');
    if (this.needLib) {
      out.push(...BLOOD_LIB_RUNTIME, '');
      out.push(...this.jsonEncoders.render());
    }
    if (this.statics.length > 0) out.push(STATIC_RUNTIME);
    const usesDb = this.usesDb();
    if (usesDb) {
      out.push(DB_RUNTIME);
      for (const [obj, rowName] of this.dbRows) {
        out.push('@derive(sql.Row)');
        out.push(`priv struct ${rowName} {`);
        for (const f of obj.fields) {
          out.push(`    @sql.Row(column: ${bloodString(f.name)})`);
          out.push(`    ${fieldBlood(f.name)}: ${bloodType(f.type)}`);
        }
        out.push('}');
        out.push('');
      }
      for (const h of this.dbHelpers) {
        out.push(`priv fn ${h.name}(sql_text: str, params: [str]) -> Vec<${h.obj.name}> needs { sql.Db } {`);
        out.push('    let vals = Vec.new<sql.Val>()');
        out.push('    for p in params {');
        out.push('        vals.push(sql.text(p))');
        out.push('    }');
        out.push(`    let rows: Vec<${h.rowName}> = sql.query_as<${h.rowName}>(sql_text, vals.view_of()) ?? Vec.new<${h.rowName}>()`);
        out.push(`    let out: Vec<${h.obj.name}> = []`);
        out.push('    for row in move rows {');
        const inits = h.obj.fields.map((f) => `${fieldBlood(f.name)}: row.${fieldBlood(f.name)}`).join(', ');
        out.push(`        out.push(${h.obj.name} { ${inits} })`);
        out.push('    }');
        out.push('    out');
        out.push('}');
        out.push('');
      }
    }
    out.push(...this.body);
    return {
      blood: out.join('\n') + '\n',
      port: this.portExpr ? this.expr(this.portExpr) : '8080i64',
      routes: this.routes.map((r) => ({ method: r.method, pattern: r.pattern })),
      staticCount: this.statics.length,
      templateCount: this.templates.length,
      usesDb,
      dbPath: this.dbPath,
    };
  }

  stateStructLines(): string[] {
    const out: string[] = ['struct BsState {'];
    for (const decl of this.globals.keys()) {
      out.push(`    ${decl.blood}: ${bloodType(decl.type)}`);
    }
    out.push('    bw_sessions: Map<str, str>');
    out.push('    bw_sess_exp: Map<str, i64>');
    out.push('    bw_sess_writes: i64');
    out.push('    bw_session_ttl: i64');
    out.push('    bw_secret: str');
    out.push('    bw_logging: bool');
    out.push('    bw_shutdown_token: str');
    out.push('    bw_env: Map<str, str>');
    out.push('    bw_stop: bool');
    out.push('}');
    return out;
  }

  collectGlobals(): void {
    for (const s of this.res.topStmts) {
      if (s.kind === 'let' && s.decl) this.globals.set(s.decl, { init: s.init, stmt: s });
    }
  }

  /** Expressions that can trap at runtime and are guarded by the generated code (division, indexing). */
  isFaultOp(e: Expr): boolean {
    if (e.kind === 'index') return true;
    if (e.kind === 'binary' && (e.op === '/' || e.op === '%')) {
      const t = e.left.ty;
      return !t || t.kind === 'number';
    }
    return false;
  }

  analyzeFunctions(): void {
    for (const fn of this.res.fns) {
      let state = false;
      let ctx = false;
      let stdio = false;
      let fs = false;
      let rand = false;
      let db = false;
      let fault = false;
      const onExpr = (e: Expr): void => {
        if (e.kind === 'ident' && e.decl && this.globals.has(e.decl)) state = true;
        if (e.kind === 'call' && e.builtin === 'console.log') stdio = true;
        if (e.kind === 'call' && e.builtin === 'server') {
          const w = e.webProp ?? '';
          if (w.startsWith('req.') || w.startsWith('res.')) ctx = true;
          if (w === 'session.get' || w === 'session.set' || w === 'session.destroy' || w === 'csrfToken' || w === 'csrfCheck') {
            ctx = true;
            state = true;
            rand = true;
          }
          if (w === 'hashPassword') rand = true;
          if (w === 'env') state = true;
          if (w === 'fileRead' || w === 'fileWrite' || w === 'fileReadBytes' || w === 'fileWriteBytes') fs = true;
          if (w === 'dbExec' || w === 'dbQuery' || w === 'dbScript') db = true;
        }
        if (this.isFaultOp(e)) fault = true;
      };
      for (const s of fn.body) visitStmt(s, onExpr);
      this.stateFns.set(fn, state);
      this.ctxFns.set(fn, ctx);
      this.stdioFns.set(fn, stdio);
      this.fsFns.set(fn, fs);
      this.randFns.set(fn, rand);
      this.dbFns.set(fn, db);
      this.faultFns.set(fn, fault);
    }
    const propagate = (maps: Map<FnInfo, boolean>[]): void => {
      for (const fn of this.res.fns) {
        for (const c of fn.calls) {
          const callee = this.res.fnMap.get(c);
          if (!callee) continue;
          for (const m of maps) {
            if (!m.get(fn) && m.get(callee)) m.set(fn, true);
          }
        }
      }
    };
    const allMaps = (): Map<FnInfo, boolean>[] => [this.stateFns, this.ctxFns, this.stdioFns, this.fsFns, this.randFns, this.dbFns, this.faultFns];
    const anyChange = (): number => {
      let n = 0;
      for (const m of allMaps()) {
        for (const v of m.values()) if (v) n++;
      }
      return n;
    };
    let before = anyChange();
    for (;;) {
      propagate(allMaps());
      const after = anyChange();
      if (after === before) break;
      before = after;
    }
  }

  collectServerStatements(): void {
    for (const s of this.res.topStmts) {
      if (s.kind === 'func') continue;
      visitStmt(s, (e) => {
        if (e.kind !== 'call' || e.builtin !== 'server') return;
        if (e.webProp === 'route' && e.route) this.routes.push(e.route);
        if (e.webProp === 'listen') this.portExpr = e.args[0];
        if (e.webProp === 'static') {
          const prefix = (e.args[0] as Expr & { kind: 'string' }).value;
          const dir = (e.args[1] as Expr & { kind: 'string' }).value;
          this.statics.push({ prefix, dir });
        }
        if (e.webProp === 'dbOpen') {
          const a = e.args[0];
          if (a && a.kind === 'string') this.dbPath = a.value;
        }
      });
    }
    const registerTpl = (e: Expr): void => {
      if (e.kind === 'call' && e.builtin === 'server' && e.webProp === 'render' && e.tpl) {
        if (!this.tplNames.has(e.tpl)) {
          const fnName = `bs_tpl_${this.templates.length + 1}`;
          this.tplNames.set(e.tpl, fnName);
          this.templates.push({ fnName, tpl: e.tpl });
        }
      }
    };
    for (const s of this.res.topStmts) if (s.kind !== 'func') visitStmt(s, registerTpl);
    for (const fn of this.res.fns) for (const s of fn.body) visitStmt(s, registerTpl);

    const registerDb = (e: Expr): void => {
      if (e.kind === 'call' && e.builtin === 'server' && e.webProp === 'dbQuery' && e.dbShape) {
        const obj = e.dbShape;
        if (this.dbCallHelpers.has(e)) return;
        let entry = this.dbHelpers.find((h) => h.obj === obj);
        if (!entry) {
          const n = this.dbHelpers.length + 1;
          entry = { name: `bsw_db_query_${n}`, rowName: `BswDbRow${n}`, obj };
          this.dbHelpers.push(entry);
          this.dbRows.set(obj, entry.rowName);
        }
        this.dbCallHelpers.set(e, entry.name);
      }
    };
    for (const s of this.res.topStmts) if (s.kind !== 'func') visitStmt(s, registerDb);
    for (const fn of this.res.fns) for (const s of fn.body) visitStmt(s, registerDb);

    // Top-level statements that run at startup (everything except globals and route/static/listen/dbOpen declarations).
    let direct = false;
    let directFs = false;
    let directRand = false;
    let directDb = false;
    let directFault = false;
    for (const s of this.res.topStmts) {
      if (s.kind === 'func') continue;
      visitStmt(s, (e) => {
        if (e.kind === 'call' && e.builtin === 'console.log') direct = true;
        if (e.kind === 'call' && e.builtin === 'server') {
          const w = e.webProp ?? '';
          if (w === 'fileRead' || w === 'fileWrite' || w === 'fileReadBytes' || w === 'fileWriteBytes') directFs = true;
          if (w === 'session.get' || w === 'session.set' || w === 'session.destroy' || w === 'csrfToken' || w === 'csrfCheck' || w === 'hashPassword') directRand = true;
          if (w === 'dbExec' || w === 'dbQuery' || w === 'dbScript') directDb = true;
        }
        if (this.isFaultOp(e)) directFault = true;
      });
      if (s.kind === 'let') continue; // global initializers are evaluated in the state literal
      if (s.kind === 'expr' && s.expr.kind === 'call' && s.expr.builtin === 'server') {
        const prop = s.expr.webProp;
        if (prop === 'route' || prop === 'static' || prop === 'listen' || prop === 'dbOpen') continue;
      }
      this.initStmts.push(s);
    }
    let viaStdio = false;
    let viaFs = false;
    let viaRand = false;
    let viaDb = false;
    for (const c of this.res.main.calls) {
      const callee = this.res.fnMap.get(c);
      if (!callee) continue;
      if (this.stdioFns.get(callee)) viaStdio = true;
      if (this.fsFns.get(callee)) viaFs = true;
      if (this.randFns.get(callee)) viaRand = true;
      if (this.dbFns.get(callee)) viaDb = true;
    }
    this.topLevelStdio = direct || viaStdio;
    this.topLevelFs = directFs || viaFs;
    this.topLevelRand = directRand || viaRand;
    this.topLevelDb = directDb || viaDb;
    this.topLevelFault = directFault;
  }

  anyStdio(): boolean {
    return [...this.stdioFns.values()].some(Boolean);
  }

  anyFs(): boolean {
    return this.statics.length > 0 || [...this.fsFns.values()].some(Boolean) || this.topLevelFs;
  }

  anyRand(): boolean {
    return [...this.randFns.values()].some(Boolean) || this.effects.randFns.size > 0 || this.effects.mainRand;
  }

  anyClock(): boolean {
    return this.effects.clockFns.size > 0 || this.effects.mainClock;
  }

  anyDbCalls(): boolean {
    return [...this.dbFns.values()].some(Boolean) || this.topLevelDb;
  }

  usesDb(): boolean {
    return this.anyDbCalls() || this.dbPath !== null;
  }

  needsStdio(): boolean {
    return this.anyStdio() || this.topLevelStdio;
  }

  needsClause(names: string[]): string {
    return names.length > 0 ? ` needs { ${names.join(', ')} }` : '';
  }

  runtimeNeeds(opts: { stdio?: boolean; fs?: boolean; rand?: boolean; clock?: boolean; db?: boolean }): string[] {
    const needs: string[] = [];
    if (opts.stdio) needs.push('std.sys.Stdio');
    if (opts.fs) needs.push('std.sys.Fs');
    if (opts.rand) {
      needs.push('std.sys.Random');
      needs.push('std.sys.Clock');
    } else if (opts.clock) {
      needs.push('std.sys.Clock');
    }
    if (opts.db) needs.push('sql.Db');
    return needs;
  }

  emitTemplateFn(entry: TemplateEntry): void {
    const d = entry.tpl.dataType;
    if (d.kind !== 'object') throw new Error('internal: template data must be an object');
    this.line('@overflow(wrap)');
    this.line(`priv fn ${entry.fnName}(d: ${d.name}) -> str {`);
    this.indent++;
    this.line('let out = ""');
    const scope: { name: string; blood: string; type: Type }[] = [];
    this.rqAvailable = false;
    this.emitTplNodes(entry.tpl.nodes, scope, d);
    this.line('return out');
    this.indent--;
    this.line('}');
    this.blank();
  }

  resolveTplPath(path: string[], scope: { name: string; blood: string; type: Type }[], dataType: Type & { kind: 'object' }): { code: string; type: Type } {
    const [first, ...rest] = path;
    let code: string;
    let cur: Type;
    const local = [...scope].reverse().find((l) => l.name === first);
    if (local) {
      code = local.blood;
      cur = local.type;
    } else {
      const f = dataType.fields.find((x) => x.name === first);
      if (!f) throw new Error(`internal: unknown template field '${first}'`);
      code = `d.${fieldBlood(first)}`;
      cur = f.type;
    }
    for (const part of rest) {
      if (cur.kind !== 'object') throw new Error(`internal: template field ${part} on non-object`);
      code = `${code}.${fieldBlood(part)}`;
      const f = cur.fields.find((x) => x.name === part);
      if (!f) throw new Error(`internal: unknown template field '${part}'`);
      cur = f.type;
    }
    return { code, type: cur };
  }

  emitTplNodes(nodes: TplNode[], scope: { name: string; blood: string; type: Type }[], dataType: Type & { kind: 'object' }): void {
    let counter = 0;
    for (const n of nodes) {
      if (n.kind === 'text') {
        this.line(`out.push(${bloodString(n.text)})`);
        continue;
      }
      if (n.kind === 'interp') {
        const r = this.resolveTplPath(n.path, scope, dataType);
        if (r.type.kind === 'string') {
          if (n.raw) this.line(`out.push(${r.code})`);
          else this.line(`out.push(bsw_html_escape(${r.code}))`);
        } else {
          this.line(`out.push("\${${r.code}}")`);
        }
        continue;
      }
      if (n.kind === 'if') {
        const r = this.resolveTplPath(n.path, scope, dataType);
        this.line(`if ${r.code} {`);
        this.indent++;
        this.emitTplNodes(n.children, scope, dataType);
        this.indent--;
        if (n.elseChildren.length > 0) {
          this.line('} else {');
          this.indent++;
          this.emitTplNodes(n.elseChildren, scope, dataType);
          this.indent--;
        }
        this.line('}');
        continue;
      }
      if (n.kind === 'for') {
        const r = this.resolveTplPath(n.path, scope, dataType);
        if (r.type.kind !== 'array') throw new Error('internal: for over non-array');
        const binder = `v_t${scope.length}_${mangle(n.varName)}_${counter++}`;
        this.line(`for ${binder} in ${r.code} {`);
        this.indent++;
        scope.push({ name: n.varName, blood: binder, type: r.type.elem });
        this.emitTplNodes(n.children, scope, dataType);
        scope.pop();
        this.indent--;
        this.line('}');
      }
    }
  }

  // ------------------------------------------------------------- functions

  fnUsesCtx(fn: FnInfo): boolean {
    return this.ctxFns.get(fn) === true || this.faultFns.get(fn) === true;
  }

  emitFunction(fn: FnInfo): void {
    const usesState = this.stateFns.get(fn) === true;
    const usesCtx = this.fnUsesCtx(fn);
    const usesStdio = this.stdioFns.get(fn) === true;
    const params = [
      ...(usesState ? ['mut st: BsState'] : []),
      ...(usesCtx ? ['mut rq: BswCtx'] : []),
      ...fn.params.map((p) => `${p.blood}: ${bloodType(p.type)}`),
    ].join(', ');
    let sig = `priv fn ${fn.blood}(${params})`;
    if (fn.returnType.kind !== 'void') sig += ` -> ${bloodType(fn.returnType)}`;
    const needs: string[] = [];
    if (usesStdio) needs.push('std.sys.Stdio');
    if (this.fsFns.get(fn)) needs.push('std.sys.Fs');
    if (this.randFns.get(fn) || this.effects.randFns.has(fn.name)) needs.push('std.sys.Random');
    if (this.randFns.get(fn) || this.effects.clockFns.has(fn.name)) needs.push('std.sys.Clock');
    if (this.dbFns.get(fn)) needs.push('sql.Db');
    sig += this.needsClause(needs);
    if (this.effects.throwFns.has(fn.name)) sig += ' fails { BsThrow }';
    this.line('@overflow(wrap)');
    this.line(`${sig} {`);
    this.indent++;
    this.loops = [];
    this.cbStack = [];
    this.narrowVars = new Map();
    this.curFnReturn = fn.returnType;
    this.rqAvailable = true;
    for (const st of fn.body) this.emitStmt(st);
    if (fn.returnType.kind !== 'void') {
      const last = this.body.length > 0 ? this.body[this.body.length - 1].trim() : '';
      if (!last.startsWith('return')) this.line(`return ${defaultFor(fn.returnType)}`);
    }
    this.curFnReturn = null;
    this.rqAvailable = false;
    this.loops = [];
    this.cbStack = [];
    this.narrowVars = new Map();
    this.indent--;
    this.line('}');
    this.blank();
  }

  emitDispatch(): void {
    const needs = this.runtimeNeeds({ stdio: this.needsStdio(), fs: this.anyFs(), rand: this.anyRand(), clock: this.anyClock(), db: this.anyDbCalls() });
    this.line(`priv fn bsw_dispatch(mut st: BsState, mut rq: BswCtx)${this.needsClause(needs)} {`);
    this.indent++;
    let usedSt = false;
    if (this.routes.length === 0 && this.statics.length === 0) {
      this.line('let _ = st');
      this.line('let _ = rq');
      usedSt = true;
    }
    const handlers: FnInfo[] = [...this.routes.map((r) => r.handler)];
    for (const r of this.routes) {
      let condMethod = '';
      if (r.method === 'GET') condMethod = '(rq.method == "GET" || rq.method == "HEAD") && ';
      else if (r.method !== '*') condMethod = `rq.method == ${bloodString(r.method)} && `;
      this.line(`if ${condMethod}bsw_match_route(mut rq, ${bloodString(r.pattern)}) {`);
      this.indent++;
      const usesState = this.stateFns.get(r.handler) === true;
      if (usesState) usedSt = true;
      const callArgs: string[] = [];
      if (usesState) callArgs.push('mut st');
      if (this.fnUsesCtx(r.handler)) callArgs.push('mut rq');
      if (this.effects.throwFns.has(r.handler.name)) {
        this.useLib();
        this.line('try {');
        this.indent++;
        this.line(`${r.handler.blood}(${callArgs.join(', ')})?`);
        this.indent--;
        this.line('} catch {');
        this.indent++;
        this.line('BsThrow { msg } => {');
        this.indent++;
        this.line('bsw_fault(mut rq, msg.clone())');
        this.indent--;
        this.line('}');
        this.indent--;
        this.line('}');
      } else {
        this.line(`${r.handler.blood}(${callArgs.join(', ')})`);
      }
      this.line('return');
      this.indent--;
      this.line('}');
      // Method-not-allowed tracking: the path matches this route, but the method does not.
      const missMethod =
        r.method === '*' ? null : r.method === 'GET' ? '!(rq.method == "GET" || rq.method == "HEAD")' : `rq.method != ${bloodString(r.method)}`;
      if (missMethod) {
        this.line(`if ${missMethod} && bsw_route_matches(rq.path, ${bloodString(r.pattern)}) {`);
        this.indent++;
        this.line(`rq.allow = bsw_allow_add(rq.allow.clone(), ${bloodString(r.method)})`);
        if (r.method === 'GET') this.line('rq.allow = bsw_allow_add(rq.allow.clone(), "HEAD")');
        this.indent--;
        this.line('}');
      }
    }
    for (const st of this.statics) {
      this.line(`bsw_serve_static(mut rq, ${bloodString(st.prefix)}, ${bloodString(st.dir)})`);
      this.line('if rq.responded { return }');
    }
    if (!usedSt) this.line('let _ = st');
    this.indent--;
    this.line('}');
    this.blank();
  }

  /** Runs under the state lock: parse one request, dispatch it, build the response and keep-alive decision. */
  emitHandleLocked(): void {
    const needs = this.runtimeNeeds({ stdio: true, fs: this.anyFs(), rand: this.anyRand(), clock: this.anyClock(), db: this.anyDbCalls() });
    if (!needs.includes('std.sys.Clock')) needs.push('std.sys.Clock');
    this.line(`priv fn bsw_handle_locked(mut st: BsState, full: [u8]) -> (Vec<u8>, bool)${this.needsClause(needs)} {`);
    this.indent++;
    this.line('let t0 = std.time.wall_ns()');
    this.line('let rq = bsw_ctx_new()');
    this.line('bsw_parse_request(full, mut rq)');
    this.line('if rq.method == "POST" && rq.path == "/__shutdown" {');
    this.indent++;
    this.line('if st.bw_shutdown_token.len() > 0u64 && bsw_ct_eq_str(bsw_header(rq.headers, "x-shutdown-token"), st.bw_shutdown_token.clone()) {');
    this.indent++;
    this.line('st.bw_stop = true');
    this.line('rq.close = true');
    this.line('rq.status = 200i64');
    this.line('rq.out_body = "shutting down"');
    this.line('rq.responded = true');
    this.indent--;
    this.line('} else {');
    this.indent++;
    this.line('rq.status = 404i64');
    this.line('rq.out_body = "404 Not Found"');
    this.line('rq.responded = true');
    this.indent--;
    this.line('}');
    this.indent--;
    this.line('} else {');
    this.indent++;
    this.line('bsw_dispatch(mut st, mut rq)');
    this.indent--;
    this.line('}');
    this.line('if rq.fault.len() > 0u64 {');
    this.indent++;
    this.line('let fault_msg = rq.fault.clone()');
    this.line('bsw_log("[bs] 500 \${rq.method} \${rq.path} (\${fault_msg})")');
    this.line('rq.status = 500i64');
    this.line('rq.ctype = "text/plain; charset=utf-8"');
    this.line('rq.has_bytes = false');
    this.line('rq.out_body = "500 Internal Server Error"');
    this.line('rq.extra = ""');
    this.line('rq.responded = true');
    this.indent--;
    this.line('} else if !rq.responded {');
    this.indent++;
    this.line('if rq.allow.len() > 0u64 {');
    this.indent++;
    this.line('rq.status = 405i64');
    this.line('let cur = rq.extra.clone()');
    this.line('rq.extra = std.text.concat(cur, "Allow: \${rq.allow}\\r\\n")');
    this.line('rq.out_body = "405 Method Not Allowed"');
    this.indent--;
    this.line('} else {');
    this.indent++;
    this.line('rq.status = 404i64');
    this.line('rq.out_body = "404 Not Found"');
    this.indent--;
    this.line('}');
    this.line('rq.ctype = "text/plain; charset=utf-8"');
    this.line('rq.responded = true');
    this.indent--;
    this.line('}');
    this.line('if st.bw_logging {');
    this.indent++;
    this.line('let ms = (std.time.wall_ns() - t0) / 1000000i64');
    this.line('bsw_log("[bs] \${rq.method} \${rq.path} \${rq.status} \${ms}ms")');
    this.indent--;
    this.line('}');
    this.line('let head_only = rq.method == "HEAD"');
    this.line('let close_after = rq.close');
    this.line('let resp = bsw_build_response(rq, head_only)');
    this.line('(resp, close_after)');
    this.indent--;
    this.line('}');
    this.blank();
  }

  /** Top-level startup statements (non-declaration top-level code), run once under the state lock. */
  emitInit(): void {
    if (this.initStmts.length === 0) return;
    const needs = this.runtimeNeeds({ stdio: this.topLevelStdio, fs: this.topLevelFs, rand: this.topLevelRand || this.effects.mainRand, clock: this.anyClock(), db: this.topLevelDb });
    const throws = this.effects.mainThrows;
    this.line(`priv fn bsw_run_init(mut st: BsState) -> str${this.needsClause(needs)} {`);
    this.indent++;
    this.line('let irq = bsw_ctx_new()');
    if (throws) {
      this.useLib();
      this.line('try {');
      this.indent++;
      this.line('bsw_init(mut st, mut irq)?');
      this.indent--;
      this.line('} catch {');
      this.indent++;
      this.line('BsThrow { msg } => {');
      this.indent++;
      this.line('bsw_fault(mut irq, msg.clone())');
      this.indent--;
      this.line('}');
      this.indent--;
      this.line('}');
    } else {
      this.line('bsw_init(mut st, mut irq)');
    }
    this.line('irq.fault.clone()');
    this.indent--;
    this.line('}');
    this.blank();
    this.line(`priv fn bsw_init(mut st: BsState, mut rq: BswCtx)${this.needsClause(needs)}${throws ? ' fails { BsThrow }' : ''} {`);
    this.indent++;
    this.loops = [];
    this.cbStack = [];
    this.curFnReturn = null;
    this.rqAvailable = true;
    for (const s of this.initStmts) this.emitStmt(s);
    this.rqAvailable = false;
    this.loops = [];
    this.indent--;
    this.line('}');
    this.blank();
  }

  /** Serves one accepted connection: keep-alive request loop with idle/read timeouts and drain awareness. */
  emitServeClient(): void {
    const needs = ['std.sys.Net', 'std.sys.Poll', ...this.runtimeNeeds({ stdio: true, fs: this.anyFs(), rand: this.anyRand(), clock: this.anyClock(), db: this.anyDbCalls() })];
    if (!needs.includes('std.sys.Clock')) needs.push('std.sys.Clock');
    this.line(`priv fn bsw_serve_client(move client: std.os.Fd, mut cpoller: std.sys.Poller, state: view std.sync.Shared<std.sync.Mutex<BsState>>, bsw_idle_ns: u64, bsw_read_ns: u64, bsw_limit: u64)${this.needsClause(needs)} {`);
    this.indent++;
    this.line('let _ = std.sys.Poll.register_fd(mut cpoller, std.os.Fd.borrow(client), std.sys.Token { raw: 1u64 }, std.sys.Interest.of(.Readable)) ?? ()');
    this.line('let keep = true');
    this.line('let first_req = true');
    this.line('while keep {');
    this.indent++;
    this.line('let go = true');
    this.line('if !first_req {');
    this.indent++;
    this.line('let idle_deadline = std.time.wall_ns() + bsw_idle_ns.to_i64()');
    this.line('if !bsw_wait_readable(mut cpoller, idle_deadline, state) { go = false }');
    this.indent--;
    this.line('}');
    this.line('first_req = false');
    this.line('if !go {');
    this.indent++;
    this.line('keep = false');
    this.indent--;
    this.line('} else {');
    this.indent++;
    this.line('let got = bsw_read_http(client, mut cpoller, state, bsw_read_ns, bsw_limit)');
    this.line('let (full, rstatus): (Vec<u8>, u8) = got');
    this.line('if rstatus == 1u8 {');
    this.indent++;
    this.line('keep = false');
    this.indent--;
    this.line('} else if rstatus == 2u8 {');
    this.indent++;
    // Drain (bounded) what the client is still sending so closing the socket does not reset the 413 response.
    this.line('let drain_budget = bsw_limit * 4u64 + 65536u64');
    this.line('let drain = std.bytes.Bytes.with_capacity(1024)');
    this.line('let drained = false');
    this.line('while !drained {');
    this.indent++;
    this.line('let drain_deadline = std.time.wall_ns() + 250000000i64');
    this.line('if !bsw_wait_readable(mut cpoller, drain_deadline, state) {');
    this.indent++;
    this.line('drained = true');
    this.indent--;
    this.line('} else {');
    this.indent++;
    this.line('let dn = std.sys.Net.recv_upto(client, mut drain, 65536u64) ?? 0u64');
    this.line('if dn == 0u64 || drain.len() > drain_budget { drained = true }');
    this.indent--;
    this.line('}');
    this.indent--;
    this.line('}');
    this.line('let msg413 = "HTTP/1.1 413 Payload Too Large\\r\\nContent-Type: text/plain; charset=utf-8\\r\\nContent-Length: 21\\r\\nConnection: close\\r\\n\\r\\n413 Payload Too Large"');
    this.line('let _ = std.sys.Net.send(client, msg413) ?? ()');
    this.line('keep = false');
    this.indent--;
    this.line('} else {');
    this.indent++;
    this.line('let outcome = std.sync.Shared.with_mutex<BsState, (Vec<u8>, bool)>(state, { mut s: BsState => bsw_handle_locked(mut s, full.view_of()) })');
    this.line('let (resp, close_conn): (Vec<u8>, bool) = outcome');
    this.line('let _ = std.sys.Net.send(client, resp.view_of()) ?? ()');
    this.line('if close_conn { keep = false }');
    this.indent--;
    this.line('}');
    this.indent--;
    this.line('}');
    this.indent--;
    this.line('}');
    this.line('let _ = std.sys.Poll.deregister_fd(mut cpoller, std.os.Fd.borrow(client)) ?? ()');
    this.line('std.sys.Net.close_quiet(move client)');
    this.indent--;
    this.line('}');
    this.blank();
  }

  /** One worker thread: polls the non-blocking listener, accepts connections and serves them until shutdown. */
  emitWorkerLoop(): void {
    const needs = ['std.sys.Net', 'std.sys.Poll', ...this.runtimeNeeds({ stdio: true, fs: this.anyFs(), rand: this.anyRand(), clock: this.anyClock(), db: this.anyDbCalls() })];
    if (!needs.includes('std.sys.Clock')) needs.push('std.sys.Clock');
    this.line(`priv fn bsw_worker_loop(listener: std.os.Fd, move state: std.sync.Shared<std.sync.Mutex<BsState>>, bsw_idle_ns: u64, bsw_read_ns: u64, bsw_limit: u64)${this.needsClause(needs)} fails { std.sys.IoError } {`);
    this.indent++;
    this.line('defer std.sync.Shared.release_mutex<BsState>(move state)');
    this.line('let lpoller: std.sys.Poller = std.sys.Poll.open()?');
    this.line('defer { let _ = std.sys.Poll.close(mut lpoller) ?? () }');
    this.line('let cpoller: std.sys.Poller = std.sys.Poll.open()?');
    this.line('defer { let _ = std.sys.Poll.close(mut cpoller) ?? () }');
    this.line('let _ = std.sys.Poll.register_fd(mut lpoller, std.os.Fd.borrow(listener), std.sys.Token { raw: 1u64 }, std.sys.Interest.of(.Readable)) ?? ()');
    this.line('let levents: Vec<std.sys.PollEvent> = Vec.with_capacity(4)');
    this.line('let running = true');
    this.line('while running {');
    this.indent++;
    this.line('if bsw_stopping(state) {');
    this.indent++;
    this.line('running = false');
    this.indent--;
    this.line('} else {');
    this.indent++;
    this.line('levents.clear()');
    this.line('let lr = std.sys.Poll.wait(mut lpoller, mut levents, .Some(100000000u64)) ?? 0u64');
    this.line('if lr > 0u64 {');
    this.indent++;
    this.line('let got = bsw_try_accept(listener)');
    this.line('match got {');
    this.indent++;
    this.line('.Some(client) => {');
    this.indent++;
    this.line('bsw_serve_client(move client, mut cpoller, state, bsw_idle_ns, bsw_read_ns, bsw_limit)');
    this.indent--;
    this.line('},');
    this.line('.None => (),');
    this.indent--;
    this.line('}');
    this.indent--;
    this.line('}');
    this.indent--;
    this.line('}');
    this.indent--;
    this.line('}');
    this.indent--;
    this.line('}');
    this.blank();
  }

  emitMain(): void {
    const usesDb = this.usesDb();
    const needs: string[] = ['std.sys.Net', 'std.sys.Env', 'std.sys.Poll', 'std.sys.Stdio', 'std.sys.Random', 'std.sys.Clock'];
    if (this.anyFs() && !usesDb) needs.push('std.sys.Fs');
    this.line(`pub fn main() -> u8${this.needsClause(needs)}${usesDb ? ' fails { sql.Error }' : ''} {`);
    this.indent++;
    this.line('try {');
    this.indent++;
    if (usesDb) {
      const dbPath = this.dbPath ?? 'app.db';
      this.line(`provide { std.sys.SystemFs, std.sys.Clock.Live, sql.sqlite.Open(${bloodString(dbPath)}, sql.sqlite.OpenOptions {}) } {`);
      this.indent++;
    }
    // Shared state: global initializers (the checker guarantees they do not reference other globals).
    this.line('let state = std.sync.Shared.new_mutex<BsState>(BsState {');
    this.indent++;
    for (const [decl, info] of this.globals) {
      const init = info.init ? this.coerce(decl.type, info.init) : defaultFor(decl.type);
      this.line(`${decl.blood}: ${init},`);
    }
    this.line('bw_sessions: Map.new(),');
    this.line('bw_sess_exp: Map.new(),');
    this.line('bw_sess_writes: 0i64,');
    this.line('bw_session_ttl: bsw_session_ttl(),');
    this.line('bw_logging: bsw_logging(),');
    this.line('bw_shutdown_token: bsw_env_os("SHUTDOWN_TOKEN"),');
    this.line('bw_secret: bsw_random_hex(32u64),');
    this.line('bw_env: bsw_env_snapshot(),');
    this.line('bw_stop: false,');
    this.indent--;
    this.line('})');
    this.line('defer std.sync.Shared.release_mutex<BsState>(move state)');
    if (this.initStmts.length > 0) {
      this.line('let init_fault = std.sync.Shared.with_mutex<BsState, str>(state, { mut s: BsState => bsw_run_init(mut s) })');
      this.line('if init_fault.len() > 0u64 { bsw_log("[bs] startup fault: \${init_fault}") }');
    }
    const portCode = this.portExpr ? `bsw_port_of(${this.expr(this.portExpr)})` : '8080u16';
    this.line(`let bsw_port: u16 = ${portCode}`);
    this.line('let bsw_env_port = bsw_env_u64("PORT", 0u64)');
    this.line('if bsw_env_port > 0u64 && bsw_env_port <= 65535u64 { bsw_port = bsw_env_port.to_u16() }');
    this.line('let listener = std.sys.Net.listen(std.sys.SocketAddr.localhost(bsw_port), std.sys.ListenOptions {})?');
    this.line('defer std.sys.Net.close_quiet(move listener)');
    this.line('let _ = std.sys.Net.set_nonblocking(listener, true) ?? ()');
    this.line('let bsw_workers = 16u64');
    this.line('let bsw_env_workers = bsw_env_u64("WORKERS", 0u64)');
    this.line('if bsw_env_workers >= 1u64 && bsw_env_workers <= 64u64 { bsw_workers = bsw_env_workers }');
    this.line('let bsw_idle_ns = bsw_env_u64("IDLE_TIMEOUT_MS", 5000u64) * 1000000u64');
    this.line('let bsw_read_ns = bsw_env_u64("READ_TIMEOUT_MS", 10000u64) * 1000000u64');
    this.line('let bsw_limit = bsw_env_u64("MAX_BODY_BYTES", 1048576u64)');
    this.line('provide { std.tasks.PoolTasks } {');
    this.indent++;
    this.line('scope {');
    this.indent++;
    this.line('let tasks = Vec.new_linear<std.tasks.Task<(), std.tasks.NoError>>()');
    this.line('for _w in 0..bsw_workers {');
    this.indent++;
    this.line('tasks.push_linear(fork { bsw_worker_loop(listener, state.share(), bsw_idle_ns, bsw_read_ns, bsw_limit) ?? () })');
    this.indent--;
    this.line('}');
    this.line('Vec.drain_with<std.tasks.Task<(), std.tasks.NoError>>(move tasks) { move t => t.join_ok() }');
    this.indent--;
    this.line('}');
    this.indent--;
    this.line('}');
    if (usesDb) {
      this.indent--;
      this.line('}');
    }
    this.line('0');
    this.indent--;
    this.line('} catch {');
    this.indent++;
    this.line(usesDb ? '_ => 1,' : 'std.sys.IoError { .. } => 1,');
    this.indent--;
    this.line('}');
    this.indent--;
    this.line('}');
  }

  emitBody(s: Stmt): void {
    if (s.kind === 'block') {
      for (const st of s.body) this.emitStmt(st);
    } else {
      this.emitStmt(s);
    }
  }

  incCbNest(): void {
    const cb = this.cbStack[this.cbStack.length - 1];
    if (cb) cb.nest++;
  }

  decCbNest(): void {
    const cb = this.cbStack[this.cbStack.length - 1];
    if (cb) cb.nest--;
  }

  withNarrow<T>(decl: Decl, name: string, fn: () => T): T {
    const prev = this.narrowVars.get(decl.id);
    this.narrowVars.set(decl.id, name);
    try {
      return fn();
    } finally {
      if (prev === undefined) this.narrowVars.delete(decl.id);
      else this.narrowVars.set(decl.id, prev);
    }
  }

  emitReturn(s: Stmt & { kind: 'return' }): void {
    const cb = this.cbStack[this.cbStack.length - 1];
    if (cb) {
      if (cb.nest > 0) {
        this.fail(s, 'return inside a loop or switch within an arrow callback is not supported on the Blood backend yet; restructure the callback or run with --backend js');
      }
      if (s.value) {
        if (cb.retType.kind === 'void') this.fail(s, 'return with a value in a void arrow callback is not supported');
        this.line(`${cb.retVar} = ${this.coerce(cb.retType, s.value)}`);
      }
      this.line('break');
      return;
    }
    if (!s.value) {
      this.line('return');
      return;
    }
    const ret = this.curFnReturn;
    const code = ret && ret.kind === 'optional' ? this.coerce(ret, s.value) : this.expr(s.value);
    this.line(`return ${code}`);
  }

  emitSwitch(s: Stmt & { kind: 'switch' }): void {
    const discT = s.disc.ty as Type;
    const sw = this.fresh('sw');
    this.line(`let ${sw}: ${bloodType(discT)} = ${this.expr(s.disc)}`);
    this.line('while true {');
    this.indent++;
    this.loops.push({ kind: 'switch' });
    this.incCbNest();
    const tests = s.cases.filter((c) => c.test !== null);
    const def = s.cases.find((c) => c.test === null);
    let opened = 0;
    tests.forEach((c, idx) => {
      const lhs = this.copy(discT, sw);
      this.line(`${idx === 0 ? 'if' : '} else if'} ${lhs} == ${this.expr(c.test as Expr)} {`);
      this.indent++;
      for (const st of c.body) this.emitStmt(st);
      this.indent--;
      opened++;
    });
    if (def) {
      if (tests.length > 0) this.line('} else {');
      else this.line('if true {');
      this.indent++;
      for (const st of def.body) this.emitStmt(st);
      this.indent--;
      opened++;
    } else if (tests.length === 0) {
      this.line('if true {');
      this.indent++;
      this.indent--;
      opened++;
    }
    if (opened > 0) this.line('}');
    const hasDefault = s.cases.some((c) => c.test === null);
    const terminates = hasDefault && s.cases.every((c) => serverBlockTerminates(c.body));
    if (!terminates) this.line('break');
    this.decCbNest();
    this.loops.pop();
    this.indent--;
    this.line('}');
  }

  emitStmt(s: Stmt): void {
    switch (s.kind) {
      case 'let': {
        const decl = s.decl as Decl;
        const init = s.init ? this.coerce(decl.type, s.init) : defaultFor(decl.type);
        this.line(`let ${decl.blood}: ${bloodType(decl.type)} = ${init}`);
        return;
      }
      case 'expr': {
        const code = this.exprEffect(s.expr);
        const t = s.expr.ty;
        if (s.expr.kind !== 'assign' && s.expr.kind !== 'update' && t && t.kind !== 'void') {
          this.line(`let _ = ${code}`);
        } else {
          this.line(code);
        }
        return;
      }
      case 'block':
        for (const st of s.body) this.emitStmt(st);
        return;
      case 'if':
        this.emitIf(s, 'if');
        return;
      case 'switch':
        this.emitSwitch(s);
        return;
      case 'dowhile': {
        const flag = this.fresh('dw');
        this.line(`let ${flag}: bool = true`);
        this.incCbNest();
        this.line(`while (${flag} || ${this.expr(s.test)}) {`);
        this.indent++;
        this.line(`${flag} = false`);
        this.loops.push({ kind: 'while' });
        this.emitBody(s.body);
        this.loops.pop();
        this.indent--;
        this.line('}');
        this.decCbNest();
        return;
      }
      case 'throw':
        this.useLib();
        this.line(`fail BsThrow { msg: ${this.expr(s.value)} }`);
        return;
      case 'try': {
        const canThrow = stmtsCanThrow(s.body, this.effects.throwFns);
        if (!canThrow) {
          for (const st of s.body) this.emitStmt(st);
          return;
        }
        this.useLib();
        this.line('try {');
        this.indent++;
        for (const st of s.body) this.emitStmt(st);
        this.indent--;
        this.line('} catch {');
        this.indent++;
        if (s.catchDecl) {
          this.line('BsThrow { msg } => {');
          this.indent++;
          this.line(`let ${s.catchDecl.blood}: str = msg`);
          for (const st of s.catchBody) this.emitStmt(st);
          this.indent--;
          this.line('}');
        } else {
          this.line('BsThrow { msg: _ } => {');
          this.indent++;
          for (const st of s.catchBody) this.emitStmt(st);
          this.indent--;
          this.line('}');
        }
        this.indent--;
        this.line('}');
        return;
      }
      case 'while':
        this.incCbNest();
        this.line(`while ${this.expr(s.test)} {`);
        this.indent++;
        this.loops.push({ kind: 'while' });
        this.emitBody(s.body);
        this.loops.pop();
        this.indent--;
        this.line('}');
        this.decCbNest();
        return;
      case 'for':
        this.emitFor(s);
        return;
      case 'forof': {
        const decl = s.decl as Decl;
        this.incCbNest();
        this.line(`for ${decl.blood} in ${this.expr(s.iterable)} {`);
        this.indent++;
        this.loops.push({ kind: 'forof' });
        this.emitBody(s.body);
        this.loops.pop();
        this.indent--;
        this.line('}');
        this.decCbNest();
        return;
      }
      case 'return':
        this.emitReturn(s);
        return;
      case 'break':
        this.line('break');
        return;
      case 'continue': {
        const loop = this.loops[this.loops.length - 1];
        if (loop && loop.kind === 'for' && loop.updateCode) this.line(loop.updateCode);
        this.line('continue');
        return;
      }
      case 'func':
        throw new Error('internal: function statement reached emitStmt');
    }
  }

  emitIf(s: Stmt & { kind: 'if' }, keyword: string): void {
    let cond: string;
    let consDecl: Decl | undefined;
    let consName: string | undefined;
    if (s.narrowCons) {
      consDecl = s.narrowCons;
      consName = this.fresh('n');
      cond = `${s.narrowCons.blood} is .Some(${consName})`;
    } else if (s.narrowAlt) {
      cond = `${s.narrowAlt.blood}.is_none()`;
    } else {
      cond = this.expr(s.test);
    }
    this.line(`${keyword} ${cond} {`);
    this.indent++;
    if (consDecl && consName) {
      this.withNarrow(consDecl, consName, () => this.emitBody(s.consequent));
    } else {
      this.emitBody(s.consequent);
    }
    this.indent--;
    if (!s.alternate) {
      this.line('}');
      return;
    }
    if (s.alternate.kind === 'if' && !s.narrowAlt) {
      this.emitIf(s.alternate, '} else if');
      return;
    }
    this.line('} else {');
    this.indent++;
    if (s.narrowAlt) {
      const nm = this.fresh('n');
      const altDecl = s.narrowAlt;
      this.line(`if ${altDecl.blood} is .Some(${nm}) {`);
      this.indent++;
      this.withNarrow(altDecl, nm, () => this.emitBody(s.alternate as Stmt));
      this.indent--;
      this.line('}');
    } else {
      this.emitBody(s.alternate);
    }
    this.indent--;
    this.line('}');
  }

  emitFor(s: Stmt & { kind: 'for' }): void {
    if (s.init) {
      if (s.init.kind === 'let') this.emitStmt(s.init);
      else this.line(this.exprEffect(s.init.expr));
    }
    const test = s.test ? this.expr(s.test) : 'true';
    const updateCode = s.update ? this.exprEffect(s.update) : undefined;
    this.incCbNest();
    this.line(`while ${test} {`);
    this.indent++;
    this.loops.push({ kind: 'for', updateCode });
    this.emitBody(s.body);
    this.loops.pop();
    if (updateCode) this.line(updateCode);
    this.indent--;
    this.line('}');
    this.decCbNest();
  }

  exprEffect(e: Expr): string {
    if (e.kind === 'assign') return this.assignCode(e);
    if (e.kind === 'update') return this.updateCode(e);
    // server declarations are compile-time only; as statements they become no-ops
    if (e.kind === 'call' && e.builtin === 'server' && ['route', 'static', 'listen'].includes(e.webProp ?? '')) {
      return '()';
    }
    return this.expr(e);
  }

  // ------------------------------------------------------------- lvalues

  receiver(e: Expr): string {
    if (e.kind === 'index' && this.rqAvailable) {
      const g = this.indexGuard(e.object, e.index);
      if (g) return this.expr(e);
    }
    if (e.kind === 'ident' || e.kind === 'member' || e.kind === 'index') return this.place(e);
    return this.expr(e);
  }

  place(e: Expr): string {
    switch (e.kind) {
      case 'ident': {
        const decl = e.decl as Decl;
        const narrowed = this.narrowVars.get(decl.id);
        if (narrowed) return narrowed;
        if (this.globals.has(decl)) return `st.${decl.blood}`;
        return decl.blood;
      }
      case 'member':
        return `${this.place(e.object)}.${fieldBlood(e.property)}`;
      case 'index':
        return `${this.receiver(e.object)}[(${this.expr(e.index)}).to_u64()]`;
      default:
        throw new Error(`internal: invalid place expression ${e.kind}`);
    }
  }

  /** True when an expression is safe to evaluate more than once (no calls, assignments or side effects). */
  isPure(e: Expr): boolean {
    switch (e.kind) {
      case 'number':
      case 'float':
      case 'string':
      case 'boolean':
      case 'ident':
        return true;
      case 'unary':
        return this.isPure(e.expr);
      case 'binary':
      case 'logical':
        return this.isPure(e.left) && this.isPure(e.right);
      case 'cond':
        return this.isPure(e.test) && this.isPure(e.consequent) && this.isPure(e.alternate);
      case 'member':
        return this.isPure(e.object);
      case 'index':
        return this.isPure(e.object) && this.isPure(e.index);
      default:
        return false;
    }
  }

  /** Bounds-check guard data for an array index on a place receiver with a pure index expression (null when unguardable). */
  indexGuard(obj: Expr, idx: Expr): { objCode: string; idxCode: string } | null {
    if (!(obj.kind === 'ident' || obj.kind === 'member' || obj.kind === 'index')) return null;
    if (!this.isPure(idx)) return null;
    return { objCode: this.place(obj), idxCode: this.expr(idx) };
  }

  /** A valid default value expression for any type (used as the fallback of guarded index reads). */
  defaultExpr(t: Type): string {
    switch (t.kind) {
      case 'number': return '0i64';
      case 'float': return '0.0f64';
      case 'string': return '""';
      case 'boolean': return 'false';
      case 'void': return '()';
      case 'bytes': return 'Vec.new<u8>()';
      case 'array': return `Vec.new<${bloodType(t.elem)}>()`;
      case 'map': return `Map.new<${bloodType(t.key)}, ${bloodType(t.value)}>()`;
      case 'set': return `Set.new<${bloodType(t.elem)}>()`;
      case 'optional': return '.None';
      case 'json': return '.JNull';
      case 'object':
        return `${t.name} { ${t.fields.map((f) => `${fieldBlood(f.name)}: ${this.defaultExpr(f.type)}`).join(', ')} }`;
    }
  }

  indexExprGuarded(e: Expr & { kind: 'index' }, g: { objCode: string; idxCode: string }): string {
    const et = e.ty as Type;
    const acc = `${g.objCode}[(${g.idxCode}).to_u64()]`;
    const raw = isScalar(et) ? acc : `(${acc}).clone()`;
    return `(if ${g.idxCode} >= 0i64 && (${g.idxCode}).to_u64() < ${g.objCode}.len() { ${raw} } else { bsw_idx_fault(mut rq, ${this.defaultExpr(et)}) })`;
  }

  /** Bounds-checked write to an array element; evaluates an impure index once via a block-scoped temp. */
  indexWrite(obj: Expr, idx: Expr, core: (acc: string) => string): string | null {
    if (!(obj.kind === 'ident' || obj.kind === 'member' || obj.kind === 'index')) return null;
    const g = this.indexGuard(obj, idx);
    if (g) {
      const acc = `${g.objCode}[(${g.idxCode}).to_u64()]`;
      return `if ${g.idxCode} >= 0i64 && (${g.idxCode}).to_u64() < ${g.objCode}.len() { ${core(acc)} } else { bsw_fault(mut rq, "index out of range") }`;
    }
    const objCode = this.place(obj);
    const tmp = `bsw_ix${++this.tmpCounter}`;
    const idxCode = this.expr(idx);
    const acc = `${objCode}[${tmp}.to_u64()]`;
    return `{ let ${tmp} = ${idxCode}; if ${tmp} >= 0i64 && ${tmp}.to_u64() < ${objCode}.len() { ${core(acc)} } else { bsw_fault(mut rq, "index out of range") } }`;
  }

  assignCode(e: Expr & { kind: 'assign' }): string {
    const lhs = e.target.kind === 'index' ? null : this.place(e.target);
    const tt = e.target.ty as Type;
    let core: (l: string) => string;
    if (e.op === '=') {
      const v = this.coerce(tt, e.value);
      core = (l) => `${l} = ${v}`;
    } else if (e.op === '+=' && tt.kind === 'string') {
      const valueCode = (e.value.ty as Type).kind === 'string' ? this.expr(e.value) : `"${this.interpPart(e.value)}"`;
      core = (l) => `${l} = std.text.concat(${l}, ${valueCode})`;
    } else {
      const v = this.expr(e.value);
      core = (l) => `${l} ${e.op} ${v}`;
    }
    if (e.target.kind === 'index' && this.rqAvailable) {
      const guarded = this.indexWrite(e.target.object, e.target.index, core);
      if (guarded) return guarded;
    }
    return core(lhs ?? this.place(e.target));
  }

  updateCode(e: Expr & { kind: 'update' }): string {
    const tt = e.target.ty as Type;
    const step = tt.kind === 'float' ? '1.0f64' : '1i64';
    const core = (l: string): string => (e.op === '++' ? `${l} += ${step}` : `${l} -= ${step}`);
    if (e.target.kind === 'index' && this.rqAvailable) {
      const guarded = this.indexWrite(e.target.object, e.target.index, core);
      if (guarded) return guarded;
    }
    return core(this.place(e.target));
  }

  // ------------------------------------------------------------- expressions

  expr(e: Expr): string {
    switch (e.kind) {
      case 'number':
        return `${normalizeInt(e.value)}i64`;
      case 'float':
        return `${e.value}f64`;
      case 'string':
        return bloodString(e.value);
      case 'boolean':
        return e.value ? 'true' : 'false';
      case 'null':
        return '.None';
      case 'template': {
        let out = '"';
        for (const p of e.parts) {
          if (typeof p === 'string') out += escapeStringBody(p);
          else out += this.interpPart(p);
        }
        return out + '"';
      }
      case 'ident': {
        const decl = e.decl as Decl;
        const narrowed = this.narrowVars.get(decl.id);
        if (narrowed) {
          const t = e.ty ?? decl.type;
          return isScalar(t) ? narrowed : `${narrowed}.clone()`;
        }
        if (this.globals.has(decl)) {
          const access = `st.${decl.blood}`;
          return isScalar(decl.type) ? access : `${access}.clone()`;
        }
        return isScalar(decl.type) ? decl.blood : `${decl.blood}.clone()`;
      }
      case 'arrow':
        return this.fail(e, 'function-typed values and stored arrows are not supported on the Blood backend yet; use inline arrows in array methods or run with --backend js');
      case 'unary': {
        const inner = this.expr(e.expr);
        if (e.op === '!') return `(!${inner})`;
        if (e.op === '+') return `(${inner})`;
        return (e.ty as Type).kind === 'float' ? `(0.0f64 - ${inner})` : `(0i64 - ${inner})`;
      }
      case 'binary': {
        if (e.op === '??') {
          const left = this.expr(e.left);
          const right = this.expr(e.right);
          if ((e.ty as Type).kind === 'optional') {
            const tmp = this.fresh('opt');
            return `({\n    let ${tmp}: ${bloodType(e.ty as Type)} = ${left}\n    if ${tmp}.is_none() {\n        ${tmp} = ${right}\n    }\n    ${tmp}\n})`;
          }
          return `(${left} ?? ${right})`;
        }
        if ((e.op === '==' || e.op === '!=') && (e.left.kind === 'null' || e.right.kind === 'null')) {
          const opt = e.left.kind === 'null' ? e.right : e.left;
          return `${this.expr(opt)}${e.op === '==' ? '.is_none()' : '.is_some()'}`;
        }
        const left = this.expr(e.left);
        const right = this.expr(e.right);
        if (e.op === '+' && (e.ty as Type).kind === 'string') {
          const l = (e.left.ty as Type).kind === 'string' ? left : `"${this.interpPart(e.left, left)}"`;
          const r = (e.right.ty as Type).kind === 'string' ? right : `"${this.interpPart(e.right, right)}"`;
          return `std.text.concat(${l}, ${r})`;
        }
        if ((e.op === '/' || e.op === '%') && (e.left.ty as Type).kind === 'number' && this.rqAvailable) {
          return `${e.op === '/' ? 'bsw_div' : 'bsw_mod'}(${left}, ${right}, mut rq)`;
        }
        return `(${left} ${e.op} ${right})`;
      }
      case 'logical':
        return `(${this.expr(e.left)} ${e.op} ${this.expr(e.right)})`;
      case 'cond': {
        const rt = e.ty as Type;
        if (rt.kind === 'optional') {
          return `(if ${this.expr(e.test)} { ${this.coerce(rt, e.consequent)} } else { ${this.coerce(rt, e.alternate)} })`;
        }
        return `(if ${this.expr(e.test)} { ${this.expr(e.consequent)} } else { ${this.expr(e.alternate)} })`;
      }
      case 'call': {
        if (e.builtin === 'console.log') {
          if (e.args.length === 0) return 'bsw_log("")';
          const parts = e.args.map((a) => this.interpPart(a)).join(' ');
          return `bsw_log("${parts}")`;
        }
        if (e.builtin === 'array.push') {
          const recv = e.callee.kind === 'member' ? e.callee.object : e.callee;
          const recvT = recv.ty as Type & { kind: 'array' };
          return `${this.place(recv)}.push(${this.coerce(recvT.elem, e.args[0])})`;
        }
        if (e.builtin === 'array.join') {
          const recv = e.callee.kind === 'member' ? e.callee.object : e.callee;
          const recvT = recv.ty as Type & { kind: 'array' };
          const sep = this.expr(e.args[0]);
          if (recvT.elem.kind === 'string') return `std.text.join(${this.receiver(recv)}, ${sep})`;
          this.useLib();
          const helper = recvT.elem.kind === 'number' ? 'bs_join_i64' : recvT.elem.kind === 'float' ? 'bs_join_f64' : 'bs_join_bool';
          return `${helper}(${this.expr(recv)}, ${sep})`;
        }
        if (e.builtin === 'array') return this.arrayCall(e);
        if (e.builtin === 'map' || e.builtin === 'set') return this.mapSetCall(e);
        if (e.builtin === 'string') {
          return this.stringMethod(e);
        }
        if (e.builtin === 'math') {
          return this.mathCall(e);
        }
        if (e.builtin === 'json') {
          return this.jsonCall(e);
        }
        if (e.builtin === 'global') {
          if (e.webProp === 'nowMs') {
            this.useLib();
            return 'bs_now_ms()';
          }
          const a = this.expr(e.args[0]);
          if (e.webProp === 'jsonString') {
            this.needJsonString = true;
            return `bsw_json_string(${a})`;
          }
          if (e.webProp === 'dateText') {
            this.useLib();
            return `bs_date_text(${a})`;
          }
          return e.webProp === 'parseInt'
            ? `(std.num.parse_i64(${a}.trim()) ?? 0i64)`
            : `(std.num.parse_f64(${a}.trim()) ?? 0.0f64)`;
        }
        if (e.builtin === 'server') {
          return this.serverCall(e);
        }
        const fn = e.fn as FnInfo;
        if (!fn) {
          return this.fail(e, 'function-typed values and stored arrows are not supported on the Blood backend yet; use inline arrows in array methods or run with --backend js');
        }
        const callArgs: string[] = [];
        if (this.stateFns.get(fn)) callArgs.push('mut st');
        if (this.fnUsesCtx(fn)) callArgs.push('mut rq');
        e.args.forEach((a, i) => {
          const p = fn.params[i];
          callArgs.push(p ? this.coerce(p.type, a) : this.expr(a));
        });
        const q = this.effects.throwFns.has(fn.name) ? '?' : '';
        return `${fn.blood}(${callArgs.join(', ')})${q}`;
      }
      case 'member': {
        const ot = e.object.ty as Type;
        if ((ot.kind === 'array' || ot.kind === 'string') && e.property === 'length') {
          return `${this.receiver(e.object)}.len().to_i64()`;
        }
        if (ot.kind === 'map') {
          return `std.Map.len(${this.receiver(e.object)}).to_i64()`;
        }
        if (ot.kind === 'set') {
          return `std.Set.len(${this.receiver(e.object)}).to_i64()`;
        }
        const access = `${this.receiver(e.object)}.${fieldBlood(e.property)}`;
        return isScalar(e.ty as Type) ? access : `(${access}).clone()`;
      }
      case 'index': {
        const et = e.ty as Type;
        if (this.rqAvailable) {
          const g = this.indexGuard(e.object, e.index);
          if (g) return this.indexExprGuarded(e, g);
          // Impure index (e.g. xs[parseInt(s)]) or non-place receiver: evaluate once through a checked helper.
          return `bsw_idx_or(mut rq, ${this.expr(e.object)}, ${this.expr(e.index)}, ${this.defaultExpr(et)})`;
        }
        const access = `${this.receiver(e.object)}[(${this.expr(e.index)}).to_u64()]`;
        return isScalar(et) ? access : `(${access}).clone()`;
      }
      case 'array': {
        const t = e.ty as Type;
        if (e.elements.length === 0 && t.kind === 'array') {
          return `Vec.new<${bloodType(t.elem)}>()`;
        }
        if (t.kind !== 'array') throw new Error('internal: array literal without array type');
        return `[${e.elements.map((el) => this.coerce(t.elem, el)).join(', ')}]`;
      }
      case 'object': {
        const obj = e.obj as ObjectInfo;
        const byName = new Map<string, Expr>();
        for (const f of e.fields) byName.set(f.name, f.value);
        const parts = obj.fields.map((f) => `${fieldBlood(f.name)}: ${this.expr(byName.get(f.name) as Expr)}`);
        return `${obj.name} { ${parts.join(', ')} }`;
      }
      case 'assign':
      case 'update':
        throw new Error(`internal: ${e.kind} expression used as a value`);
    }
  }

  // ------------------------------------------------------------- phase 13 shared helpers

  copy(t: Type, code: string): string {
    return isScalar(t) ? code : `(${code}).clone()`;
  }

  coerce(target: Type, e: Expr): string {
    if (target.kind !== 'optional') return this.expr(e);
    const src = e.ty as Type | undefined;
    if (src && src.kind === 'optional') return this.expr(e);
    if (e.kind === 'null' || (src && src.kind === 'null')) return '.None';
    return `.Some(${this.expr(e)})`;
  }

  interpPart(e: Expr, code?: string): string {
    const c = code ?? this.expr(e);
    const t = e.ty as Type | undefined;
    if (t && t.kind === 'float') {
      this.useLib();
      return `\${bs_f64_text(${c})}`;
    }
    return `\${${c}}`;
  }

  block(fn: () => void): string {
    const savedBody = this.body;
    const savedIndent = this.indent;
    const buf: string[] = [];
    this.body = buf;
    this.indent = 1;
    try {
      fn();
    } finally {
      this.body = savedBody;
      this.indent = savedIndent;
    }
    const closeIndent = '    '.repeat(savedIndent);
    return `{\n${buf.join('\n')}\n${closeIndent}}`;
  }

  callbackArrow(e: Expr, what: string): Expr & { kind: 'arrow' } {
    if (e.kind === 'arrow') return e;
    this.fail(e, `${what} needs an inline arrow callback on the Blood backend yet; function-typed values are not supported (run with --backend js)`);
  }

  emitArrowCall(
    arrow: Expr & { kind: 'arrow' },
    bindings: { type: Type; value: string }[],
    retType: Type | undefined,
    resultVar: string,
  ): void {
    if (arrow.exprBody) {
      arrow.params.forEach((p, i) => {
        const d = p.decl as Decl;
        const b = bindings[i];
        this.line(`let ${d.blood}: ${bloodType(d.type)} = ${b.value}`);
      });
      if (retType && retType.kind !== 'void') {
        this.line(`${resultVar} = ${this.coerce(retType, arrow.exprBody)}`);
      } else {
        this.line(this.exprEffect(arrow.exprBody));
      }
      return;
    }
    const cbRet = retType ?? primType('void');
    this.cbStack.push({ retVar: resultVar, retType: cbRet, nest: 0 });
    this.line('while true {');
    this.indent++;
    arrow.params.forEach((p, i) => {
      const d = p.decl as Decl;
      const b = bindings[i];
      this.line(`let ${d.blood}: ${bloodType(d.type)} = ${b.value}`);
    });
    for (const st of arrow.body) this.emitStmt(st);
    this.line('break');
    this.indent--;
    this.line('}');
    this.cbStack.pop();
  }

  arrayCall(e: Expr & { kind: 'call' }): string {
    const recvExpr = e.callee.kind === 'member' ? e.callee.object : e.callee;
    const recvT = recvExpr.ty as Type;
    if (recvT.kind !== 'array') throw new Error('internal: array method on non-array');
    const elem = recvT.elem;
    const A = e.args;
    const prop = e.webProp ?? '';
    switch (prop) {
      case 'pop':
        this.useLib();
        return `bs_vec_pop_opt(mut ${this.place(recvExpr)})`;
      case 'shift':
        this.useLib();
        return `bs_vec_shift_opt(mut ${this.place(recvExpr)})`;
      case 'unshift':
        this.useLib();
        return `bs_vec_unshift(mut ${this.place(recvExpr)}, ${this.coerce(elem, A[0])})`;
      case 'reverse':
        return `std.Vec.reverse(mut ${this.place(recvExpr)})`;
      case 'slice':
        this.useLib();
        return `bs_vec_slice(${this.expr(recvExpr)}, ${this.expr(A[0])}, ${A[1] ? this.expr(A[1]) : '9223372036854775807i64'})`;
      case 'concat':
        this.useLib();
        return `bs_vec_concat(${this.expr(recvExpr)}, ${this.expr(A[0])})`;
      case 'indexOf':
        this.useLib();
        return `bs_vec_index_of(${this.expr(recvExpr)}, ${this.expr(A[0])})`;
      case 'includes':
        this.useLib();
        return `(bs_vec_index_of(${this.expr(recvExpr)}, ${this.expr(A[0])}) >= 0i64)`;
      case 'map': {
        const arrow = this.callbackArrow(A[0], "'map'");
        const outT = e.ty as Type & { kind: 'array' };
        const outElem = outT.elem;
        const retType = (arrow.ty as Type & { kind: 'function' }).ret;
        return this.block(() => {
          const recv = this.fresh('ar');
          const out = this.fresh('ao');
          const i = this.fresh('ai');
          const el = this.fresh('ael');
          const ret = this.fresh('aret');
          this.line(`let ${recv}: ${bloodType(recvT)} = ${this.expr(recvExpr)}`);
          this.line(`let ${out}: ${bloodType(outT)} = Vec.new<${bloodType(outElem)}>()`);
          this.line(`let ${i}: u64 = 0u64`);
          this.line(`while ${i} < ${recv}.len() {`);
          this.indent++;
          this.line(`let ${el}: ${bloodType(elem)} = ${this.copy(elem, `${recv}[${i}]`)}`);
          this.line(`let ${ret}: ${bloodType(retType)} = ${defaultFor(retType)}`);
          this.emitArrowCall(arrow, [{ type: elem, value: this.copy(elem, el) }], retType, ret);
          this.line(`${out}.push(${ret})`);
          this.line(`${i} += 1u64`);
          this.indent--;
          this.line('}');
          this.line(out);
        });
      }
      case 'filter': {
        const arrow = this.callbackArrow(A[0], "'filter'");
        return this.block(() => {
          const recv = this.fresh('ar');
          const out = this.fresh('ao');
          const i = this.fresh('ai');
          const el = this.fresh('ael');
          const ret = this.fresh('ab');
          this.line(`let ${recv}: ${bloodType(recvT)} = ${this.expr(recvExpr)}`);
          this.line(`let ${out}: ${bloodType(recvT)} = Vec.new<${bloodType(elem)}>()`);
          this.line(`let ${i}: u64 = 0u64`);
          this.line(`while ${i} < ${recv}.len() {`);
          this.indent++;
          this.line(`let ${el}: ${bloodType(elem)} = ${this.copy(elem, `${recv}[${i}]`)}`);
          this.line(`let ${ret}: bool = false`);
          this.emitArrowCall(arrow, [{ type: elem, value: this.copy(elem, el) }], primType('boolean'), ret);
          this.line(`if ${ret} { ${out}.push(${this.copy(elem, el)}) }`);
          this.line(`${i} += 1u64`);
          this.indent--;
          this.line('}');
          this.line(out);
        });
      }
      case 'forEach': {
        const arrow = this.callbackArrow(A[0], "'forEach'");
        return this.block(() => {
          const recv = this.fresh('ar');
          const i = this.fresh('ai');
          const el = this.fresh('ael');
          this.line(`let ${recv}: ${bloodType(recvT)} = ${this.expr(recvExpr)}`);
          this.line(`let ${i}: u64 = 0u64`);
          this.line(`while ${i} < ${recv}.len() {`);
          this.indent++;
          this.line(`let ${el}: ${bloodType(elem)} = ${this.copy(elem, `${recv}[${i}]`)}`);
          this.emitArrowCall(arrow, [{ type: elem, value: this.copy(elem, el) }], undefined, '');
          this.line(`${i} += 1u64`);
          this.indent--;
          this.line('}');
          this.line('()');
        });
      }
      case 'some':
      case 'every': {
        const isSome = prop === 'some';
        const arrow = this.callbackArrow(A[0], `'${prop}'`);
        return this.block(() => {
          const recv = this.fresh('ar');
          const i = this.fresh('ai');
          const el = this.fresh('ael');
          const ret = this.fresh('ab');
          const res = this.fresh('ares');
          this.line(`let ${recv}: ${bloodType(recvT)} = ${this.expr(recvExpr)}`);
          this.line(`let ${res}: bool = ${isSome ? 'false' : 'true'}`);
          this.line(`let ${i}: u64 = 0u64`);
          this.line(`while ${i} < ${recv}.len() && ${isSome ? `!${res}` : res} {`);
          this.indent++;
          this.line(`let ${el}: ${bloodType(elem)} = ${this.copy(elem, `${recv}[${i}]`)}`);
          this.line(`let ${ret}: bool = false`);
          this.emitArrowCall(arrow, [{ type: elem, value: this.copy(elem, el) }], primType('boolean'), ret);
          this.line(`if ${isSome ? ret : `!${ret}`} { ${res} = ${isSome ? 'true' : 'false'} }`);
          this.line(`${i} += 1u64`);
          this.indent--;
          this.line('}');
          this.line(res);
        });
      }
      case 'find': {
        const arrow = this.callbackArrow(A[0], "'find'");
        return this.block(() => {
          const recv = this.fresh('ar');
          const i = this.fresh('ai');
          const el = this.fresh('ael');
          const ret = this.fresh('ab');
          const has = this.fresh('ahas');
          const val = this.fresh('aval');
          const out = this.fresh('aout');
          this.line(`let ${recv}: ${bloodType(recvT)} = ${this.expr(recvExpr)}`);
          this.line(`let ${has}: bool = false`);
          this.line(`let ${val}: ${bloodType(elem)} = ${defaultFor(elem)}`);
          this.line(`let ${i}: u64 = 0u64`);
          this.line(`while ${i} < ${recv}.len() && !${has} {`);
          this.indent++;
          this.line(`let ${el}: ${bloodType(elem)} = ${this.copy(elem, `${recv}[${i}]`)}`);
          this.line(`let ${ret}: bool = false`);
          this.emitArrowCall(arrow, [{ type: elem, value: this.copy(elem, el) }], primType('boolean'), ret);
          this.line(`if ${ret} { ${val} = ${this.copy(elem, el)}; ${has} = true }`);
          this.line(`${i} += 1u64`);
          this.indent--;
          this.line('}');
          this.line(`let ${out}: Option<${bloodType(elem)}> = if ${has} { .Some(${val}) } else { .None }`);
          this.line(out);
        });
      }
      case 'findIndex': {
        const arrow = this.callbackArrow(A[0], "'findIndex'");
        return this.block(() => {
          const recv = this.fresh('ar');
          const i = this.fresh('ai');
          const el = this.fresh('ael');
          const ret = this.fresh('ab');
          const idx = this.fresh('aidx');
          this.line(`let ${recv}: ${bloodType(recvT)} = ${this.expr(recvExpr)}`);
          this.line(`let ${idx}: i64 = 0i64 - 1i64`);
          this.line(`let ${i}: u64 = 0u64`);
          this.line(`while ${i} < ${recv}.len() && ${idx} < 0i64 {`);
          this.indent++;
          this.line(`let ${el}: ${bloodType(elem)} = ${this.copy(elem, `${recv}[${i}]`)}`);
          this.line(`let ${ret}: bool = false`);
          this.emitArrowCall(arrow, [{ type: elem, value: this.copy(elem, el) }], primType('boolean'), ret);
          this.line(`if ${ret} { ${idx} = ${i}.to_i64() }`);
          this.line(`${i} += 1u64`);
          this.indent--;
          this.line('}');
          this.line(idx);
        });
      }
      case 'reduce': {
        const arrow = this.callbackArrow(A[0], "'reduce'");
        const initT = e.ty as Type;
        return this.block(() => {
          const recv = this.fresh('ar');
          const acc = this.fresh('aacc');
          const i = this.fresh('ai');
          const el = this.fresh('ael');
          const ret = this.fresh('aret');
          this.line(`let ${acc}: ${bloodType(initT)} = ${this.expr(A[1])}`);
          this.line(`let ${recv}: ${bloodType(recvT)} = ${this.expr(recvExpr)}`);
          this.line(`let ${i}: u64 = 0u64`);
          this.line(`while ${i} < ${recv}.len() {`);
          this.indent++;
          this.line(`let ${el}: ${bloodType(elem)} = ${this.copy(elem, `${recv}[${i}]`)}`);
          this.line(`let ${ret}: ${bloodType(initT)} = ${defaultFor(initT)}`);
          this.emitArrowCall(
            arrow,
            [
              { type: initT, value: this.copy(initT, acc) },
              { type: elem, value: this.copy(elem, el) },
            ],
            initT,
            ret,
          );
          this.line(`${acc} = ${ret}`);
          this.line(`${i} += 1u64`);
          this.indent--;
          this.line('}');
          this.line(acc);
        });
      }
      case 'sort': {
        const place = this.place(recvExpr);
        if (A.length === 0) return `std.Vec.sort(mut ${place})`;
        const arrow = this.callbackArrow(A[0], "'sort'");
        return this.block(() => {
          const n = this.fresh('an');
          const i = this.fresh('ai');
          const j = this.fresh('aj');
          const key = this.fresh('akey');
          const go = this.fresh('ago');
          const cmp = this.fresh('acmp');
          this.line(`let ${n}: i64 = ${place}.len().to_i64()`);
          this.line(`let ${i}: i64 = 1i64`);
          this.line(`while ${i} < ${n} {`);
          this.indent++;
          this.line(`let ${key}: ${bloodType(elem)} = ${this.copy(elem, `${place}[${i}.to_u64()]`)}`);
          this.line(`let ${j}: i64 = ${i} - 1i64`);
          this.line(`let ${go}: bool = true`);
          this.line(`while ${j} >= 0i64 && ${go} {`);
          this.indent++;
          this.line(`let ${cmp}: i64 = 0i64`);
          this.emitArrowCall(
            arrow,
            [
              { type: elem, value: this.copy(elem, `${place}[${j}.to_u64()]`) },
              { type: elem, value: this.copy(elem, key) },
            ],
            primType('number'),
            cmp,
          );
          this.line(`if ${cmp} > 0i64 {`);
          this.indent++;
          this.line(`${place}[(${j} + 1i64).to_u64()] = ${this.copy(elem, `${place}[${j}.to_u64()]`)}`);
          this.line(`${j} -= 1i64`);
          this.indent--;
          this.line('} else {');
          this.indent++;
          this.line(`${go} = false`);
          this.indent--;
          this.line('}');
          this.indent--;
          this.line('}');
          this.line(`${place}[(${j} + 1i64).to_u64()] = ${key}`);
          this.line(`${i} += 1i64`);
          this.indent--;
          this.line('}');
          this.line('()');
        });
      }
      default:
        throw new Error(`internal: unknown array method '${prop}'`);
    }
  }

  mapSetCall(e: Expr & { kind: 'call' }): string {
    const prop = e.webProp ?? '';
    const A = e.args;
    if (prop === 'new') {
      const t = e.ty as Type;
      if (t.kind === 'map') return `Map.new<${bloodType(t.key)}, ${bloodType(t.value)}>()`;
      if (t.kind === 'set') return `Set.new<${bloodType(t.elem)}>()`;
      throw new Error('internal: mapNew/setNew without map/set type');
    }
    const recvExpr = e.callee.kind === 'member' ? e.callee.object : e.callee;
    const recvT = recvExpr.ty as Type;
    if (e.builtin === 'map' && recvT.kind === 'map') {
      switch (prop) {
        case 'get':
          return `std.Map.lookup(${this.receiver(recvExpr)}, ${this.expr(A[0])})`;
        case 'has':
          return `std.Map.contains(${this.receiver(recvExpr)}, ${this.expr(A[0])})`;
        case 'set':
          return `std.Map.insert(mut ${this.place(recvExpr)}, ${this.expr(A[0])}, ${this.coerce(recvT.value, A[1])})`;
        case 'delete':
          return `std.Option.is_some(std.Map.remove(mut ${this.place(recvExpr)}, ${this.expr(A[0])}))`;
        case 'clear':
          return `std.Map.clear(mut ${this.place(recvExpr)})`;
        case 'keys':
          this.useLib();
          return `bs_map_keys(${this.receiver(recvExpr)})`;
        case 'values':
          this.useLib();
          return `bs_map_values(${this.receiver(recvExpr)})`;
        default:
          throw new Error(`internal: unknown Map method '${prop}'`);
      }
    }
    switch (prop) {
      case 'add':
        return `std.Set.insert(mut ${this.place(recvExpr)}, ${this.expr(A[0])})`;
      case 'has':
        return `std.Set.contains(${this.receiver(recvExpr)}, ${this.expr(A[0])})`;
      case 'delete':
        return `std.Set.remove(mut ${this.place(recvExpr)}, ${this.expr(A[0])})`;
      case 'clear':
        return `std.Set.clear(mut ${this.place(recvExpr)})`;
      case 'values':
        this.useLib();
        return `bs_set_values(${this.receiver(recvExpr)})`;
      default:
        throw new Error(`internal: unknown Set method '${prop}'`);
    }
  }

  stringifyExpr(arg: Expr): string {
    const t = arg.ty as Type;
    switch (t.kind) {
      case 'number':
        return `"\${${this.expr(arg)}}"`;
      case 'float':
        this.useLib();
        return `"\${bs_f64_text(${this.expr(arg)})}"`;
      case 'string':
        this.needJsonString = true;
        return `bsw_json_string(${this.expr(arg)})`;
      case 'boolean':
        return `(if ${this.expr(arg)} { "true" } else { "false" })`;
      case 'null':
        return '"null"';
      case 'json':
        this.useLib();
        return `bs_json_to_text(${this.expr(arg)})`;
      case 'array':
      case 'object':
      case 'optional':
        this.useLib();
        this.needJsonString = true;
        return this.jsonEncoders.expr(t, this.expr(arg));
      default:
        throw new Error(`internal: JSON.stringify cannot serialize ${t.kind}`);
    }
  }

  jsonCall(e: Expr & { kind: 'call' }): string {
    const A = e.args;
    switch (e.webProp) {
      case 'parse':
        this.useLib();
        return `bs_json_parse(${this.expr(A[0])})`;
      case 'stringify':
        return this.stringifyExpr(A[0]);
      case 'jsonText':
        this.useLib();
        return `bs_json_text(${this.expr(A[0])})`;
      case 'jsonNumber':
        this.useLib();
        return `bs_json_num(${this.expr(A[0])})`;
      case 'jsonBool':
        this.useLib();
        return `bs_json_bool(${this.expr(A[0])})`;
      case 'jsonLength':
        this.useLib();
        return `bs_json_len(${this.expr(A[0])})`;
      case 'jsonAt':
        this.useLib();
        return `bs_json_at(${this.expr(A[0])}, ${this.expr(A[1])})`;
      case 'jsonField':
        this.useLib();
        return `bs_json_field(${this.expr(A[0])}, ${this.expr(A[1])})`;
      case 'jsonHas':
        this.useLib();
        return `bs_json_has(${this.expr(A[0])}, ${this.expr(A[1])})`;
      case 'jsonKeys':
        this.useLib();
        return `bs_json_keys(${this.expr(A[0])})`;
      case 'jsonIsNull':
        this.useLib();
        return `bs_json_is_null(${this.expr(A[0])})`;
      default:
        throw new Error(`internal: unknown JSON call '${e.webProp}'`);
    }
  }

  serverCall(e: Expr & { kind: 'call' }): string {
    const prop = e.webProp ?? '';
    if (prop === 'render') {
      const fnName = this.tplNames.get(e.tpl as TplProgram) as string;
      return `${fnName}(${this.expr(e.args[1])})`;
    }
    if (prop === 'page') {
      const fn = e.fn;
      if (!fn) return this.fail(e, 'internal: page() is missing its generated page function');
      const pageArgs: string[] = [];
      if (this.stateFns.get(fn)) pageArgs.push('mut st');
      if (this.fnUsesCtx(fn)) pageArgs.push('mut rq');
      const q = this.effects.throwFns.has(fn.name) ? '?' : '';
      return `${fn.blood}(${pageArgs.join(', ')})${q}`;
    }
    if (prop === '__bs_bhtml_raw' || prop === '__bs_bhtml_esc') {
      const arg = e.args[0];
      const at = arg.ty as Type;
      const textCode = at.kind === 'string' ? this.expr(arg) : `"${this.interpPart(arg)}"`;
      return prop === '__bs_bhtml_esc' ? `bsw_html_escape(${textCode})` : textCode;
    }
    // Compile-time-only arguments (cookie options, dbQuery row shape) are read from the AST, not emitted.
    const A = e.args.map((a, i) => ((prop === 'res.cookie' && i === 2) || (prop === 'dbQuery' && i === 2) ? '()' : this.expr(a)));
    switch (prop) {
      case 'req.method': return 'rq.method.clone()';
      case 'req.path': return 'rq.path.clone()';
      case 'req.body': return 'rq.body.clone()';
      case 'req.query': return `bsw_query(rq.query, ${A[0]})`;
      case 'req.form': return `bsw_req_form(rq, ${A[0]})`;
      case 'req.header': return `bsw_header(rq.headers, ${A[0]})`;
      case 'req.param': return `bsw_req_param(rq, ${A[0]})`;
      case 'req.cookie': return `bsw_cookie(rq.headers, ${A[0]})`;
      case 'req.json': return `bsw_json_path(rq.body, ${A[0]})`;
      case 'req.file': return `bsw_req_file(rq, ${A[0]})`;
      case 'req.fileName': return `bsw_req_file_name(rq, ${A[0]})`;
      case 'req.fileType': return `bsw_req_file_type(rq, ${A[0]})`;
      case 'res.status': return `bsw_res_status(mut rq, ${A[0]})`;
      case 'res.header': return `bsw_res_header(mut rq, ${A[0]}, ${A[1]})`;
      case 'res.cookie': {
        if (e.args.length === 3 && e.args[2].kind === 'object') {
          const opts = e.args[2];
          let secure = 'false';
          let httpOnly = 'true';
          let sameSite = '"Lax"';
          let maxAge = '0i64 - 1i64';
          let cpath = '"/"';
          for (const f of opts.fields) {
            if (f.name === 'secure' && f.value.kind === 'boolean') secure = f.value.value ? 'true' : 'false';
            if (f.name === 'httpOnly' && f.value.kind === 'boolean') httpOnly = f.value.value ? 'true' : 'false';
            if (f.name === 'sameSite' && f.value.kind === 'string') sameSite = bloodString(f.value.value);
            if (f.name === 'path' && f.value.kind === 'string') cpath = bloodString(f.value.value);
            if (f.name === 'maxAge' && f.value.kind === 'number') maxAge = `${normalizeInt(f.value.value)}i64`;
          }
          return `bsw_res_cookie_opts(mut rq, ${A[0]}, ${A[1]}, ${secure}, ${httpOnly}, ${sameSite}, ${maxAge}, ${cpath})`;
        }
        return `bsw_res_cookie(mut rq, ${A[0]}, ${A[1]})`;
      }
      case 'res.clearCookie': return `bsw_res_clear_cookie(mut rq, ${A[0]})`;
      case 'res.html': return `bsw_res_html(mut rq, ${A[0]})`;
      case 'res.text': return `bsw_res_text(mut rq, ${A[0]})`;
      case 'res.json': return `bsw_res_json(mut rq, ${A[0]})`;
      case 'res.bytes': return `bsw_res_bytes(mut rq, ${A[1]}, ${A[0]})`;
      case 'res.redirect': return `bsw_res_redirect(mut rq, ${A[0]}, ${A[1] ?? '302i64'})`;
      case 'session.get': return `bsw_session_get(rq, st, ${A[0]})`;
      case 'session.set': return `bsw_session_set(mut rq, mut st, ${A[0]}, ${A[1]})`;
      case 'session.destroy': return 'bsw_session_destroy(mut rq, mut st)';
      case 'fileRead': return `bsw_file_read(${A[0]}, ${A[1]})`;
      case 'fileWrite': return `bsw_file_write(${A[0]}, ${A[1]})`;
      case 'fileReadBytes': return `bsw_file_read_bytes(${A[0]})`;
      case 'fileWriteBytes': return `bsw_file_write_bytes(${A[0]}, ${A[1]})`;
      case 'bytesLen': return `(${A[0]}).len().to_i64()`;
      case 'bytesAt': return `bsw_bytes_at(${A[0]}, ${A[1]})`;
      case 'bytesToText': return `bsw_bytes_to_text(${A[0]})`;
      case 'bytesFromText': return `bsw_bytes_from_text(${A[0]})`;
      case 'bytesBase64': return `bsw_bytes_base64(${A[0]})`;
      case 'env': return `bsw_env(st, ${A[0]})`;
      case 'hashPassword': return `bsw_pw_hash(${A[0]})`;
      case 'verifyPassword': return `bsw_pw_verify(${A[0]}, ${A[1]})`;
      case 'csrfToken': return 'bsw_csrf_token(mut rq, mut st)';
      case 'csrfCheck': return `bsw_csrf_check(rq, st, ${A[0]})`;
      case 'dbExec': {
        const p = e.args[1].kind === 'array' ? A[1] : `${this.receiver(e.args[1])}.view_of()`;
        return `bsw_db_exec(${A[0]}, ${p})`;
      }
      case 'dbScript': return `bsw_db_script(${A[0]})`;
      case 'dbQuery': {
        const p = e.args[1].kind === 'array' ? A[1] : `${this.receiver(e.args[1])}.view_of()`;
        return `${this.dbCallHelpers.get(e)}(${A[0]}, ${p})`;
      }
      default: throw new Error(`internal: unexpected server builtin '${prop}' used as a value`);
    }
  }

  stringMethod(e: Expr & { kind: 'call' }): string {
    const recvExpr = e.callee.kind === 'member' ? e.callee.object : e.callee;
    const r = this.receiver(recvExpr);
    const owned = this.expr(recvExpr);
    const a = e.args.map((x) => this.expr(x));
    switch (e.webProp) {
      case 'trim': return `${r}.trim()`;
      case 'trimStart': return `std.text.trim_start(${owned})`;
      case 'trimEnd': return `std.text.trim_end(${owned})`;
      case 'startsWith': return `${r}.starts_with(${a[0]})`;
      case 'endsWith': return `${r}.ends_with(${a[0]})`;
      case 'contains': return `${r}.contains(${a[0]})`;
      case 'indexOf':
        return `(try { let _idx = ${r}.find(${a[0]})?; _idx.to_i64() } catch { NotFound { .. } => 0i64 - 1i64 })`;
      case 'replace': return `${r}.replace(${a[0]}, ${a[1]})`;
      case 'split': return `${r}.split(${a[0]})`;
      case 'slice':
        this.useLib();
        return `bs_str_slice(${owned}, ${a[0]}, ${a[1] ?? '9223372036854775807i64'})`;
      case 'charAt':
        this.useLib();
        return `bs_str_char_at(${owned}, ${a[0]})`;
      case 'repeat':
        this.useLib();
        return `bs_str_repeat(${owned}, ${a[0]})`;
      case 'padStart':
        this.useLib();
        return `bs_str_pad(${owned}, ${a[0]}, ${a[1]}, true)`;
      case 'padEnd':
        this.useLib();
        return `bs_str_pad(${owned}, ${a[0]}, ${a[1]}, false)`;
      case 'toUpperCase':
        this.useLib();
        return `bs_str_upper(${owned})`;
      case 'toLowerCase':
        this.useLib();
        return `bs_str_lower(${owned})`;
      default: throw new Error(`internal: unknown string method '${e.webProp}'`);
    }
  }

  mathCall(e: Expr & { kind: 'call' }): string {
    const A = e.args.map((a) => this.expr(a));
    switch (e.webProp) {
      case 'abs': return (e.ty as Type).kind === 'float' ? `std.f64.abs(${A[0]})` : `std.i64.abs(${A[0]})`;
      case 'min': return `std.num.min(${A[0]}, ${A[1]})`;
      case 'max': return `std.num.max(${A[0]}, ${A[1]})`;
      case 'sqrt': return `std.f64.sqrt(${A[0]})`;
      case 'floor': return `std.f64.floor(${A[0]})`;
      case 'ceil': return `std.f64.ceil(${A[0]})`;
      case 'round': return `std.f64.round(${A[0]})`;
      case 'pow': return `std.f64.pow(${A[0]}, ${A[1]})`;
      case 'sin': return `std.f64.sin(${A[0]})`;
      case 'cos': return `std.f64.cos(${A[0]})`;
      case 'tan': return `std.f64.tan(${A[0]})`;
      case 'trunc': return `std.f64.trunc(${A[0]})`;
      case 'random':
        this.useLib();
        return 'bs_math_random()';
      default: throw new Error(`internal: unknown Math call '${e.webProp}'`);
    }
  }
}

function serverBlockTerminates(stmts: Stmt[]): boolean {
  if (stmts.length === 0) return false;
  return serverStmtTerminates(stmts[stmts.length - 1]);
}

function serverStmtTerminates(s: Stmt): boolean {
  switch (s.kind) {
    case 'return':
    case 'throw':
      return true;
    case 'block':
      return serverBlockTerminates(s.body);
    case 'if':
      return s.alternate !== undefined && serverStmtTerminates(s.consequent) && serverStmtTerminates(s.alternate);
    case 'switch':
      return s.cases.some((c) => c.test === null) && s.cases.every((c) => serverBlockTerminates(c.body));
    case 'try':
      return serverBlockTerminates(s.body) && serverBlockTerminates(s.catchBody);
    default:
      return false;
  }
}

function bloodType(t: Type): string {
  switch (t.kind) {
    case 'function':
      throw new Error('function-typed values are not supported on the Blood backend yet');
    case 'null':
      return '()';
    default:
      return bloodTypeName(t);
  }
}

function defaultFor(t: Type): string {
  switch (t.kind) {
    case 'number': return '0i64';
    case 'float': return '0.0f64';
    case 'string': return '""';
    case 'boolean': return 'false';
    case 'bytes': return 'Vec.new<u8>()';
    case 'array': return `Vec.new<${bloodType(t.elem)}>()`;
    case 'map': return `Map.new<${bloodType(t.key)}, ${bloodType(t.value)}>()`;
    case 'set': return `Set.new<${bloodType(t.elem)}>()`;
    case 'optional': return '.None';
    case 'json': return '.JNull';
    case 'void': return '()';
    case 'object': return '// unreachable';
    default: return '// unreachable';
  }
}

function isScalar(t: Type): boolean {
  return t.kind === 'number' || t.kind === 'float' || t.kind === 'boolean' || t.kind === 'void';
}

function normalizeInt(value: string): string {
  const stripped = value.replace(/^0+(?=\d)/, '');
  return stripped.length === 0 ? '0' : stripped;
}

function escapeStringBody(s: string): string {
  let out = '';
  for (const ch of s) {
    switch (ch) {
      case '\\': out += '\\\\'; break;
      case '"': out += '\\"'; break;
      case '\n': out += '\\n'; break;
      case '\r': out += '\\r'; break;
      case '\t': out += '\\t'; break;
      case '$': out += '$$'; break;
      default: out += ch; break;
    }
  }
  return out;
}

function bloodString(s: string): string {
  return `"${escapeStringBody(s)}"`;
}
