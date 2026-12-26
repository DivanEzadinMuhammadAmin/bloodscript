// Lightweight local package manifest support (`bloodscript.json`) and package import resolution.
// Dependencies are local paths (no registry/network): deps maps a package name to a file or directory
// containing a BloodScript library (directory entry: its own bloodscript.json "entry" or index.bs/index.bloodscript).
import fs from 'node:fs';
import path from 'node:path';

export interface ProjectManifest {
  name?: string;
  version?: string;
  entry?: string;
  deps?: Record<string, string>;
}

export function findManifest(startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, 'bloodscript.json');
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function readManifest(manifestPath: string): ProjectManifest {
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new Error(`cannot parse ${manifestPath}: ${(err as Error).message}`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`${manifestPath} must contain a JSON object`);
  const m = data as ProjectManifest;
  if (m.name !== undefined && typeof m.name !== 'string') throw new Error(`${manifestPath}: "name" must be a string`);
  if (m.version !== undefined && typeof m.version !== 'string') throw new Error(`${manifestPath}: "version" must be a string`);
  if (m.entry !== undefined && typeof m.entry !== 'string') throw new Error(`${manifestPath}: "entry" must be a string`);
  if (m.deps !== undefined) {
    if (!m.deps || typeof m.deps !== 'object' || Array.isArray(m.deps)) throw new Error(`${manifestPath}: "deps" must be an object mapping package names to paths`);
    for (const [name, target] of Object.entries(m.deps)) {
      if (typeof target !== 'string') throw new Error(`${manifestPath}: dep '${name}' path must be a string`);
    }
  }
  return m;
}

export function writeManifest(manifestPath: string, manifest: ProjectManifest): void {
  const sortedDeps: Record<string, string> = {};
  if (manifest.deps) for (const k of Object.keys(manifest.deps).sort()) sortedDeps[k] = manifest.deps[k];
  const ordered: ProjectManifest = {};
  if (manifest.name !== undefined) ordered.name = manifest.name;
  if (manifest.version !== undefined) ordered.version = manifest.version;
  if (manifest.entry !== undefined) ordered.entry = manifest.entry;
  if (manifest.deps !== undefined) ordered.deps = sortedDeps;
  fs.writeFileSync(manifestPath, JSON.stringify(ordered, null, 2) + '\n', 'utf8');
}

export function initManifest(dir: string, name: string): string {
  const manifestPath = path.join(path.resolve(dir), 'bloodscript.json');
  if (fs.existsSync(manifestPath)) throw new Error(`bloodscript.json already exists in ${dir}`);
  writeManifest(manifestPath, { name, version: '0.1.0', entry: 'main.bs', deps: {} });
  return manifestPath;
}

function entryOfPackage(depRoot: string, pkgName: string, specifier: string): { ok: true; target: string } | { ok: false; error: string } {
  if (fs.existsSync(depRoot) && fs.statSync(depRoot).isFile()) {
    if (!/\.(bloodscript|bs)$/i.test(depRoot)) {
      return { ok: false, error: `package '${pkgName}' path must be a .bs/.bloodscript file or a directory (import '${specifier}')` };
    }
    return { ok: true, target: depRoot };
  }
  if (!fs.existsSync(depRoot) || !fs.statSync(depRoot).isDirectory()) {
    return { ok: false, error: `package '${pkgName}' path not found: ${depRoot}` };
  }
  const ownManifest = path.join(depRoot, 'bloodscript.json');
  if (fs.existsSync(ownManifest)) {
    let m: ProjectManifest;
    try {
      m = readManifest(ownManifest);
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
    if (m.entry) {
      const entryAbs = path.resolve(depRoot, m.entry);
      if (!fs.existsSync(entryAbs) || !fs.statSync(entryAbs).isFile()) {
        return { ok: false, error: `package '${pkgName}' entry not found: ${entryAbs} (from ${ownManifest})` };
      }
      return { ok: true, target: entryAbs };
    }
  }
  for (const guess of ['index.bs', 'index.bloodscript']) {
    const p = path.join(depRoot, guess);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) return { ok: true, target: p };
  }
  return { ok: false, error: `package '${pkgName}' has no entry file (expected bloodscript.json "entry" or index.bs in ${depRoot})` };
}

/**
 * Resolves a bare import specifier (e.g. "greeting" or "greeting/util.bs") through the nearest
 * bloodscript.json manifest. Relative imports are handled by the caller.
 */
export function resolvePackageImport(importerFile: string, specifier: string): { ok: true; target: string } | { ok: false; error: string } {
  const manifestPath = findManifest(path.dirname(path.resolve(importerFile)));
  const slash = specifier.indexOf('/');
  const pkgName = slash >= 0 ? specifier.slice(0, slash) : specifier;
  const rest = slash >= 0 ? specifier.slice(slash + 1) : '';
  if (!manifestPath) {
    return {
      ok: false,
      error: `cannot resolve package import '${specifier}': no bloodscript.json found above ${path.dirname(path.resolve(importerFile))} (run bloodscript pkg init and bloodscript pkg add ${pkgName} <path>)`,
    };
  }
  let manifest: ProjectManifest;
  try {
    manifest = readManifest(manifestPath);
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  const deps = manifest.deps ?? {};
  const depPath = deps[pkgName];
  if (depPath === undefined) {
    return {
      ok: false,
      error: `unknown package '${pkgName}' in import '${specifier}' (not listed in deps of ${manifestPath}); add it with bloodscript pkg add ${pkgName} <path>`,
    };
  }
  const manifestDir = path.dirname(manifestPath);
  const depRoot = path.resolve(manifestDir, depPath);
  if (rest.length === 0) return entryOfPackage(depRoot, pkgName, specifier);
  if (!fs.existsSync(depRoot) || !fs.statSync(depRoot).isDirectory()) {
    return { ok: false, error: `package '${pkgName}' path is not a directory: ${depRoot}` };
  }
  const target = path.resolve(depRoot, rest);
  const rel = path.relative(depRoot, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, error: `import '${specifier}' escapes package '${pkgName}' (${depRoot})` };
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    return { ok: false, error: `module not found in package '${pkgName}': '${rest}' (looked for ${target})` };
  }
  if (!/\.(bloodscript|bs)$/i.test(target)) {
    return { ok: false, error: `package import '${specifier}' must resolve to a .bs or .bloodscript file (got ${target})` };
  }
  return { ok: true, target };
}
