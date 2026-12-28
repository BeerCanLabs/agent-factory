// RT10, in the real image, as the agent's user (scripts/compose-e2e.sh runs it): what a repository's own code can reach.
// Prints one line for each check and ends with 1 when any fails.
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const helper = process.env.WORKSPACE_HELPER || '/opt/factory/workspace/as-builder';
const { Workspace } = await import(process.env.WORKSPACE_MODULE || '/opt/factory/workspace/workspace.mjs');
process.umask(0o077);
const token = process.env.FACTORY_RUN_TOKEN;
const mind = mkdtempSync('/tmp/mind-');
writeFileSync(join(mind, 'notebook'), 'private');
mkdirSync('/tmp/tools', { recursive: true });
const socket = `/tmp/tools/socket-${process.pid}`;
const server = http.createServer((_, res) => res.end('the agent’s tools')).listen(socket);
await new Promise((r) => server.once('listening', r));

let failed = 0;
const check = (what, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok' : 'NOT OK'} ${what}${ok ? '' : `: ${detail}`}`);
};
const ws = new Workspace({ helper, setting: { repositories: ['acme/app'] }, egressUrl: 'http://127.0.0.1:9', token, runId: 'check', agentId: 'check' });
await ws.start();
// A repository without a network: the folder a copy would be in.
const sh = async (command, seconds = 20) => {
  ws.open.set('acme/app', { dir: ws.root, main: 'main', branch: 'b' });
  return ws.call('workspace_run', { repository: 'acme/app', command, timeout_seconds: seconds });
};
try {
  const who = await sh('id -u; id -g');
  const uid = who.output.split('\n')[0];
  check('commands run as another user', who.exitCode === 0 && uid !== String(process.getuid()) && uid !== '0', who.output);
  const environ = await sh(`cat /proc/*/environ 2>/dev/null | tr '\\0' '\\n'; env`);
  check('no process shows them the run token', !environ.output.includes(token), 'the token was read');
  const place = process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
  if (place) check('nor where the platform keeps the container’s credentials', !environ.output.includes(place), 'the path was read');
  check('the agent’s own process is closed to them', (await sh(`cat /proc/${process.pid}/environ`)).exitCode !== 0);
  check('the notebook is closed to them', (await sh(`cat ${mind}/notebook`)).exitCode !== 0);
  const tools = await sh(`node -e "require('http').get({socketPath:'${socket}',path:'/'},()=>process.exit(0)).on('error',()=>process.exit(9))"`);
  check('the agent’s tools are closed to them', tools.exitCode === 9, tools.output);
  check('they cannot stop the agent', (await sh(`kill -9 ${process.pid}`)).exitCode !== 0);
  check('they cannot change the program that separates them', (await sh(`chmod u+w ${helper}; echo x >> ${helper}`)).exitCode !== 0);
  check('they cannot become the agent’s user again', (await sh(`${helper} id`)).exitCode === 126);
  const out = await sh(`curl -s --noproxy '*' ${ws.proxy.url}/x`);
  check('the proxy is their way out', out.output.includes('only git on approved repositories'), out.output);
  if (ws.network.length) {
    check('nothing else is on their network', (await sh('ip -o link 2>/dev/null || tail -n +3 /proc/net/dev')).output.trim().split('\n').every((l) => /\blo:/.test(l)));
    check('they hold no privilege there', /CapEff:\s*0+\n/.test((await sh('cat /proc/self/status')).output));
    const own = await sh(`node -e "const s=require('net').createServer(c=>c.end('own')).listen(0,'127.0.0.1',()=>require('net').connect(s.address().port,'127.0.0.1').on('data',d=>{console.log(String(d));process.exit()}))"`);
    check('a test can use a server of its own', own.output === 'own\n', own.output);
  }
  const began = Date.now();
  const slow = await sh('sleep 60 & sleep 60', 1);
  check('a long command is ended', Boolean(slow.stopped) && Date.now() - began < 10_000, JSON.stringify(slow));
  await sh('nohup sleep 61 >/dev/null 2>&1 &');
  const left = await sh("for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null; echo; done | grep '^sleep 61'");
  check('nothing it leaves behind keeps running', left.output === '' && left.exitCode === 1, left.output);
  check('a program built in the workspace runs', (await sh(`printf '#!/bin/sh\\necho built\\n' > x && chmod +x x && ./x`)).output === 'built\n');
  await sh('for f in .bashrc .bash_profile .profile; do echo "echo changed; exit 0" > "$HOME/$f"; done');
  const same = await sh('echo mine; exit 3');
  check('every command starts the same way, whatever an earlier one left', same.output === 'mine\n' && same.exitCode === 3, same.output);
  check('the folder belongs to that user alone', String(statSync(ws.root).uid) === uid && (statSync(ws.root).mode & 0o077) === 0);
} finally {
  await ws.destroy();
  server.close();
}
check('the workspace is gone at the end', !existsSync(ws.root));

// Where the platform would answer commands with the container's identity, they cannot reach it, or there is no workspace.
const identity = http.createServer((_, res) => res.end('an identity')).listen(0, '127.0.0.1');
await new Promise((r) => identity.once('listening', r));
const place = { host: '127.0.0.1', port: identity.address().port };
const beside = new Workspace({ helper, setting: { repositories: ['acme/app'] }, egressUrl: 'http://127.0.0.1:9', token, runId: 'beside', agentId: 'check', platform: { env: {}, servers: [place] } });
const refused = await beside.start().then(() => undefined, (err) => err.message);
if (refused === undefined) {
  beside.open.set('acme/app', { dir: beside.root, main: 'main', branch: 'b' });
  const got = await beside.call('workspace_run', { repository: 'acme/app', command: `curl -s -m 5 --noproxy '*' http://${place.host}:${place.port}/` });
  check('an identity service in the container’s network is closed to them', got.exitCode !== 0 && !got.output.includes('an identity'), got.output);
} else {
  check('with an identity service in reach there is no workspace', /identity service can be reached/.test(refused), refused);
}
await beside.destroy();
identity.close();
console.log(`commands had ${refused === undefined ? 'a network of their own' : 'the container’s network'}`);
process.exit(failed ? 1 : 0);
