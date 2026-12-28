// RT10: starts the agent's program with a workspace beside it, and destroys the workspace when the program ends.
//   node start.mjs <program> [arguments]
// The program reaches the workspace through a socket in a folder only the agent's user can open. The build user, who runs
// the repository's code, can reach neither that socket nor this process.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TOOLS, Workspace } from './workspace.mjs';

const HELPER = fileURLToPath(new URL('./as-builder', import.meta.url));
const MAX_CALL = 4 * 1024 * 1024;
const env = process.env;

/** What the factory approved for this run, or undefined: no workspace then. */
async function approvedSetting() {
  if (!env.FACTORY_URL || !env.FACTORY_RUN_ID || !env.FACTORY_RUN_TOKEN || !env.FACTORY_GATEKEEPER_EGRESS_URL) return undefined;
  for (let wait = 500; ; wait *= 2) {
    try {
      const res = await fetch(`${env.FACTORY_URL.replace(/\/$/, '')}/api/v1/runs/${env.FACTORY_RUN_ID}/agent-config`, { headers: { authorization: `Bearer ${env.FACTORY_RUN_TOKEN}` }, signal: AbortSignal.timeout(30_000) });
      if (res.ok) return (await res.json()).workspace;
      if (res.status < 500) return undefined;
    } catch { /* the factory is restarting */ }
    if (wait > 60_000) return undefined;
    await new Promise((r) => setTimeout(r, wait));
  }
}

function serve(workspace, socket) {
  const server = http.createServer(async (req, res) => {
    const answer = (value) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
    if (req.method === 'GET' && req.url === '/tools') return answer({ tools: TOOLS });
    if (req.method !== 'POST' || req.url !== '/call') { res.statusCode = 404; return answer({ error: 'not found' }); }
    try {
      let raw = '';
      for await (const chunk of req) if ((raw += chunk).length > MAX_CALL) throw new Error('the call is too large');
      const { name, arguments: args } = JSON.parse(raw);
      answer(await workspace.call(name, args));
    } catch (err) {
      answer({ error: err instanceof Error ? err.message : String(err) });
    }
  });
  return new Promise((resolve, reject) => server.once('error', reject).listen(socket, () => resolve(server)));
}

const setting = await approvedSetting();
let workspace;
let server;
let dir;
let socket;
if (setting) {
  workspace = new Workspace({ helper: HELPER, setting, egressUrl: env.FACTORY_GATEKEEPER_EGRESS_URL, token: env.FACTORY_RUN_TOKEN, runId: env.FACTORY_RUN_ID, agentId: env.AGENT_ID });
  try {
    await workspace.start();
    dir = mkdtempSync('/tmp/workspace-tools-');
    socket = `${dir}/socket`;
    server = await serve(workspace, socket);
  } catch (err) {
    // The agent still answers, and can say why it has no workspace, rather than work in one that is not kept apart.
    const why = err instanceof Error ? err.message : String(err);
    console.error(`[workspace] not available: ${why}`);
    await workspace.destroy().catch(() => undefined);
    dir ??= mkdtempSync('/tmp/workspace-tools-');
    server = await serve({ call: async () => ({ error: `This job has no workspace: ${why}. Tell the person who asked; do not try another way.`, code: 'workspace_unavailable' }) }, `${dir}/none`).catch(() => undefined);
    socket = `${dir}/none`;
  }
}

const [program, ...args] = process.argv.slice(2);
const child = spawn(program, args, { stdio: 'inherit', env: { ...env, ...(server ? { FACTORY_WORKSPACE_SOCKET: socket } : {}) } });
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => child.kill(sig));
const code = await new Promise((resolve) => {
  child.once('exit', (c, signal) => resolve(c ?? (signal ? 128 : 1)));
  child.once('error', (err) => { console.error(`[workspace] could not start ${program}: ${err.message}`); resolve(127); });
});
if (server) {
  server.closeAllConnections();
  server.close();
  await workspace.destroy().catch((err) => console.error(`[workspace] ${err.message}`));
  rmSync(dir, { recursive: true, force: true });
}
process.exit(code);
