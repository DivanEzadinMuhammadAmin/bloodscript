import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(HERE, '..');

/** Locates the Blood compiler: $BLOODSCRIPT_BLOOD, $BLOOD, the bundled toolchain, then "blood" on PATH. */
export function findBlood(): string {
  const candidates: string[] = [];
  if (process.env.BLOODSCRIPT_BLOOD) candidates.push(process.env.BLOODSCRIPT_BLOOD);
  if (process.env.BLOOD) candidates.push(process.env.BLOOD);
  candidates.push(path.join(PROJECT_ROOT, 'toolchain', 'blood-0.0.23', 'bin', 'blood.exe'));
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'blood';
}

/** Environment for Blood child processes: PATH gets the Blood bin dir and LLVM, BLOOD_CC points at clang.exe. */
export function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const blood = findBlood();
  const extraPath: string[] = [];
  if (blood !== 'blood') extraPath.push(path.dirname(blood));
  const llvmCandidates = [
    env.BLOOD_CC ? path.dirname(env.BLOOD_CC) : '',
    'C:\\Program Files\\LLVM\\bin',
  ].filter((p) => p.length > 0);
  for (const dir of llvmCandidates) {
    if (fs.existsSync(path.join(dir, 'clang.exe'))) {
      if (!env.BLOOD_CC) env.BLOOD_CC = path.join(dir, 'clang.exe');
      extraPath.push(dir);
      break;
    }
  }
  const currentPath = env.PATH ?? env.Path ?? '';
  env.PATH = [...extraPath, currentPath].filter((p) => p.length > 0).join(path.delimiter);
  return env;
}

export interface BloodResult {
  status: number;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException;
}

/** Runs the Blood compiler with captured output. */
export function bloodSpawn(args: string[], cwd: string): BloodResult {
  const blood = findBlood();
  const res = spawnSync(blood, args, { cwd, env: childEnv(), encoding: 'utf8' });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error as NodeJS.ErrnoException | undefined,
  };
}
