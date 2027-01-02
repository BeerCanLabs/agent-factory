/**
 * RT10: the way out for the workspace's commands. It listens inside the container only, keeps the run token to itself, and
 * passes on just two things to the gatekeeper-egress: git on the approved repositories, and connections to the approved
 * package sites. The gatekeeper-egress checks both again and adds the GitHub credential; nothing here ever holds one.
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { chmodSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const GIT = /^\/(git|push-[0-9a-f]{32})\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/(info\/refs\?service=git-(?:upload|receive)-pack|git-(?:upload|receive)-pack)$/;
const KEEP = ['accept', 'content-type', 'content-encoding', 'content-length', 'git-protocol', 'user-agent'];

/** Whether an approved site covers this host and port: a name, `*.name`, and port 443 unless it names one. */
export function siteApproved(sites, host, port) {
  return sites.some((entry) => {
    const [name, p] = entry.toLowerCase().split(':');
    if (Number(p ?? 443) !== port) return false;
    return name.startsWith('*.') ? host === name.slice(2) || host.endsWith(name.slice(1)) : host === name;
  });
}

export function createProxy({ egressUrl, token, repositories, packageSites }) {
  const egress = new URL(egressUrl);
  const approved = new Set(repositories.map((r) => r.toLowerCase()));
  // A push goes through an address that exists only while the workspace itself is pushing.
  const pushKeys = new Set();
  const refuse = (res, status, message) => {
    res.writeHead(status, { 'content-type': 'text/plain' });
    res.end(`${message}\n`);
  };

  const server = http.createServer((req, res) => {
    const hit = GIT.exec(req.url ?? '');
    if (!hit) return refuse(res, 403, 'workspace: only git on approved repositories and HTTPS to approved package sites leave this container');
    const [, door, owner, name, what] = hit;
    if (!approved.has(`${owner}/${name}`.toLowerCase())) return refuse(res, 403, `workspace: ${owner}/${name} is not an approved repository`);
    if (what.includes('receive-pack') && !pushKeys.has(door)) return refuse(res, 403, 'workspace: push with the commit and push tool');
    if (req.method !== (what.startsWith('info/') ? 'GET' : 'POST')) return refuse(res, 405, 'workspace: not a git request');
    const headers = Object.fromEntries(KEEP.filter((k) => req.headers[k] !== undefined).map((k) => [k, req.headers[k]]));
    const up = (egress.protocol === 'https:' ? https : http).request(
      new URL(`/github-git/${owner}/${name}.git/${what}`, egress),
      { method: req.method, headers: { ...headers, 'x-factory-run-token': token } },
      (answer) => {
        const { 'content-length': _l, 'transfer-encoding': _t, connection: _c, ...rest } = answer.headers;
        res.writeHead(answer.statusCode ?? 502, rest);
        answer.pipe(res);
        answer.on('error', () => res.destroy());
      },
    );
    up.on('error', () => (res.headersSent ? res.destroy() : refuse(res, 502, 'workspace: the gatekeeper-egress did not answer')));
    res.on('close', () => up.destroy());
    req.pipe(up);
  });

  server.on('connect', (req, client, head) => {
    client.on('error', () => client.destroy());
    const m = /^([a-z0-9.-]+):(\d{1,5})$/i.exec(req.url ?? '');
    if (!m || !siteApproved(packageSites, m[1].toLowerCase(), Number(m[2]))) return void client.end('HTTP/1.1 403 Not an approved package site\r\n\r\n');
    const port = Number(egress.port) || (egress.protocol === 'https:' ? 443 : 80);
    const up = egress.protocol === 'https:' ? tls.connect({ host: egress.hostname, port, servername: egress.hostname }) : net.connect({ host: egress.hostname, port });
    up.once(egress.protocol === 'https:' ? 'secureConnect' : 'connect', () => {
      up.write(`CONNECT ${m[1]}:${m[2]} HTTP/1.1\r\nHost: ${m[1]}:${m[2]}\r\nProxy-Authorization: Bearer ${token}\r\n\r\n`);
      if (head.length) up.write(head);
      // The gatekeeper-egress's own answer goes back as it is: opened, or refused.
      up.pipe(client);
      client.pipe(up);
    });
    up.on('error', () => client.destroy());
    client.on('close', () => up.destroy());
  });

  let local;
  return {
    async listen() {
      await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
      this.port = server.address().port;
      this.url = `http://127.0.0.1:${this.port}`;
      return this.url;
    },
    /** Answers on a socket as well, for commands on a network of their own. Only a folder's owner can put the socket in it. */
    async listenAt(socket) {
      local = net.createServer((c) => server.emit('connection', c));
      await new Promise((resolve, reject) => local.once('error', reject).listen(socket, resolve));
      chmodSync(socket, 0o666);
    },
    /** Runs `push` with an address that accepts a push, and closes it afterwards. */
    async whilePushing(push) {
      const door = `push-${randomBytes(16).toString('hex')}`;
      pushKeys.add(door);
      try {
        return await push(`${this.url}/${door}`);
      } finally {
        pushKeys.delete(door);
      }
    },
    close() {
      local?.close();
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
