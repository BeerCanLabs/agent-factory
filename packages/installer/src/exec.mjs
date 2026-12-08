import { spawnSync, spawn } from 'node:child_process';

/** Run a command, capture output. Never logs args (they may name ARNs but never secret values). */
export function run(cmd, args, { env, cwd, input, allowFail } = {}) {
  const r = spawnSync(cmd, args, { env: { ...process.env, ...env }, cwd, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw new Error(`${cmd}: ${r.error.code === 'ENOENT' ? 'not installed' : r.error.message}`);
  if (r.status !== 0 && !allowFail) throw new Error(`${cmd} ${args.slice(0, 3).join(' ')} failed (${r.status}): ${(r.stderr || r.stdout || '').trim().slice(-2000)}`);
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** Run with inherited stdio (terraform plan/apply output streams to the user). */
export function stream(cmd, args, { env, cwd } = {}) {
  return new Promise((res, rej) => {
    const c = spawn(cmd, args, { env: { ...process.env, ...env }, cwd, stdio: 'inherit' });
    c.on('error', rej);
    c.on('exit', (code) => res(code ?? 1));
  });
}
