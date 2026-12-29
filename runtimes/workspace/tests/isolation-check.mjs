// RT10, BR1, in the real image, started by its first program as the agent is (scripts/compose-e2e.sh): what a repository's
// own code can reach, and that neither it nor the agent is root or can become root.
// Prints one line for each check and ends with 1 when any fails.
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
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
/** Whether a process holds no right, can gain none, and belongs to one user that is not root, in every place Linux keeps one. */
const plain = (status) => {
  const ids = /^Uid:\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m.exec(status)?.slice(1) ?? [];
  return ids.length === 4 && new Set(ids).size === 1 && ids[0] !== '0' && !/^Cap(?:Inh|Prm|Eff|Amb):\s*0*[1-9a-f]/m.test(status) && /^NoNewPrivs:\s*1$/m.test(status) && /^Groups:\s*$/m.test(status);
};
const self = readFileSync('/proc/self/status', 'utf8');
check('the agent is not root and holds no right', plain(self), self);
const root = 'import os\nfor f in (os.setuid, os.setgid):\n  try: f(0); print("root")\n  except OSError: print("refused")';
check('the agent cannot become root', spawnSync('python3', ['-c', root], { encoding: 'utf8' }).stdout === 'refused\nrefused\n');
check('nothing it could start would make it root', spawnSync('find', ['/', '-xdev', '-type', 'f', '-perm', '/6000'], { encoding: 'utf8' }).stdout === '');
const launcher = readdirSync('/proc').find((p) => /^\d+$/.test(p) && (() => { try { return readFileSync(`/proc/${p}/cmdline`, 'utf8').startsWith(`${helper}\0--launch\0`); } catch { return false; } })());
check('the program that started it holds two rights: to change user and group', /^CapPrm:\s*0*c0$/m.test(launcher ? readFileSync(`/proc/${launcher}/status`, 'utf8') : ''), String(launcher));
check('and is closed to it', spawnSync('cat', [`/proc/${launcher}/environ`]).status !== 0 && spawnSync('kill', ['-9', String(launcher)]).status !== 0);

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
  const status = await sh('cat /proc/self/status');
  check('they hold no right', plain(status.output), status.output);
  check('they cannot become root', (await sh(`python3 -c '${root}'`)).output === 'refused\nrefused\n');
  check('the program that started them is closed to them', (await sh(`cat /proc/${launcher}/environ || kill -9 ${launcher}`)).exitCode !== 0);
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
  check('they cannot have anything started for them', (await sh(`${helper} id`)).exitCode === 126);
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
  const left = await sh("for p in /proc/[0-9]*; do { tr '\\0' ' ' < $p/cmdline; } 2>/dev/null; echo; done | grep '^sleep 61'");
  check('nothing it leaves behind keeps running', left.output === '' && left.exitCode === 1, left.output);
  // A program that ends or freezes everything it can reach, over and over, to outlive its command.
  for (const signal of ['SIGKILL', 'SIGSTOP']) {
    const fight = `import os, signal\nif os.fork(): os._exit(0)\nos.setsid()\nwhile True:\n  try: os.kill(-1, signal.${signal})\n  except OSError: pass`;
    const from = Date.now();
    await sh(`python3 -c '${fight}' >/dev/null 2>&1; sleep 1`, 3);
    const next = await sh('echo alive', 5);
    check(`a program that sends everyone ${signal} is ended too`, next.output === 'alive\n' && Date.now() - from < 15_000, JSON.stringify(next));
  }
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
