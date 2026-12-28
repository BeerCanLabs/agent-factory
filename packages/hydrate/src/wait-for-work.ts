/**
 * RT7: a container started ahead of time waits here for its run. Until it is given one it has no run token and no memory
 * and starts no worker, so nothing in it can call a model. The secret it was started with is good for one run.
 */
const RETRY_FIRST_MS = 250;
const RETRY_MAX_MS = 15_000;

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Takes a run's environment into `env` and returns true, or returns false when this container is not wanted any more and
 * must end. A container that was not started to wait returns true at once.
 */
export async function waitForWork(env: NodeJS.ProcessEnv = process.env, retryForMs = Number(env.FACTORY_RETRY_SECONDS || '300') * 1000): Promise<boolean> {
  const { FACTORY_READY_ID: id, FACTORY_READY_SECRET: secret } = env;
  if (!id) return true;
  const url = `${env.FACTORY_URL?.replace(/\/$/, '')}/api/v1/ready-containers/${id}/claim`;
  const ask = async (body: unknown): Promise<{ status: number; body?: { env?: Record<string, string> } }> => {
    let until = Date.now() + retryForMs;
    let wait = RETRY_FIRST_MS;
    for (;;) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(60_000),
        });
        // Nothing yet: the question is asked again at once, and the factory holds it open.
        if (res.status === 204) {
          until = Date.now() + retryForMs;
          wait = RETRY_FIRST_MS;
          continue;
        }
        if (res.status < 500) return { status: res.status, body: res.ok ? ((await res.json()) as { env?: Record<string, string> }) : undefined };
      } catch {
        // No answer: the control plane may be restarting (RT3).
      }
      if (Date.now() + wait > until) return { status: 0 };
      await pause(wait * (0.5 + Math.random() / 2));
      wait = Math.min(wait * 2, RETRY_MAX_MS);
    }
  };
  const given = await ask({});
  if (given.status !== 200 || !given.body?.env) {
    console.error(`[shim] this waiting container is not needed any more (${given.status || 'no answer'})`);
    return false;
  }
  // Said before anything starts: a run that has already started elsewhere must not start here too.
  const took = await ask({ confirm: true });
  if (took.status !== 200) {
    console.error(`[shim] the run was not taken (${took.status || 'no answer'})`);
    return false;
  }
  for (const name of ['FACTORY_READY_ID', 'FACTORY_READY_SECRET', 'FACTORY_MEMORY']) delete env[name];
  Object.assign(env, given.body.env);
  return true;
}
