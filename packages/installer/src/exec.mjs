import { spawnSync, spawn } from 'node:child_process';

/** Run a command, capture output. Never logs args (they may name ARNs but never secret values). */
export function run(cmd, args, { env, cwd, input, allowFail } = {}) {
  const r = spawnSync(cmd, args, { env: { ...process.env, ...env }, cwd, input, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error) {
    const message = r.error.code === 'ENOENT' ? 'not installed' : r.error.message;
    // Callers that asked to tolerate failure (a missing optional binary, a describe that may 404) must see a
    // non-zero code, not a throw. Otherwise a Linux host without secret-tool never reaches the cloud-store fallback.
    if (allowFail) return { code: r.status ?? 1, out: r.stdout || '', err: r.stderr || message, missing: r.error.code === 'ENOENT' };
    throw new Error(`${cmd}: ${message}`);
  }
  if (r.status !== 0 && !allowFail) throw new Error(`${cmd} ${args.slice(0, 3).join(' ')} failed (${r.status}): ${(r.stderr || r.stdout || '').trim().slice(-2000)}`);
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const PLAN_ONLY_NOISE = /InsecureRequestWarning|FutureWarning|warnings\.warn|terraform apply|To perform exactly these actions|Note: You didn't use the -out option|Backend initialization required|please run "terraform init"|Initial configuration of the requested backend/i;

export function cleanPlanOnlyOutput(text) {
  return String(text || '').split('\n').filter((line) => !PLAN_ONLY_NOISE.test(line)).join('\n');
}

/** Run with inherited stdio (terraform plan/apply output streams to the user). */
export function stream(cmd, args, { env, cwd, planOnly = false } = {}) {
  return new Promise((res, rej) => {
    const childEnv = { ...process.env, ...env, ...(planOnly ? { PYTHONWARNINGS: 'ignore' } : {}) };
    if (!planOnly) {
      const c = spawn(cmd, args, { env: childEnv, cwd, stdio: 'inherit' });
      c.on('error', rej);
      c.on('exit', (code) => res(code ?? 1));
      return;
    }
    const c = spawn(cmd, args, { env: childEnv, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '';
    const take = (chunk) => { buf += chunk.toString('utf8'); };
    c.stdout.on('data', take);
    c.stderr.on('data', take);
    c.on('error', rej);
    c.on('exit', (code) => {
      const out = cleanPlanOnlyOutput(buf);
      if (out) process.stdout.write(out.endsWith('\n') ? out : `${out}\n`);
      res(code ?? 1);
    });
  });
}
