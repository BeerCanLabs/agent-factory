import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { getGlobalDispatcher, setGlobalDispatcher, fetch as undiciFetch } from 'undici';
import { OUTBOUND_PROXY_ENV, createOutboundProxyDispatcher, installOutboundProxy, parseOutboundProxy } from './outbound-proxy.js';

const EXAMPLE = 'http://proxy.example.internal:8081';

test('flag unset: no proxy, nothing installed, global dispatcher unchanged', () => {
  const before = getGlobalDispatcher();
  assert.equal(parseOutboundProxy({}), undefined);
  assert.equal(parseOutboundProxy({ [OUTBOUND_PROXY_ENV]: '   ' }), undefined);
  const lines: string[] = [];
  assert.equal(installOutboundProxy({}, (l) => lines.push(l)), undefined);
  assert.equal(getGlobalDispatcher(), before);
  assert.deepEqual(lines, []);
});

test('flag set to the example proxy URL parses', () => {
  const url = parseOutboundProxy({ [OUTBOUND_PROXY_ENV]: EXAMPLE });
  assert.equal(url?.host, 'proxy.example.internal:8081');
});

test('flag malformed: a clear error that never echoes the value', () => {
  for (const bad of ['not a url', 'ftp://proxy.example.internal:8081', 'http://', 'http://user:s3cret@proxy.example.internal:8081/path', 'socks5://u:s3cret@proxy.example.internal:1080']) {
    assert.throws(
      () => parseOutboundProxy({ [OUTBOUND_PROXY_ENV]: bad }),
      (err: Error) => err.name === 'OutboundProxyConfigError' && err.message.includes(OUTBOUND_PROXY_ENV) && !err.message.includes('s3cret') && !err.message.includes('user:'),
      bad,
    );
  }
  assert.throws(() => installOutboundProxy({ [OUTBOUND_PROXY_ENV]: 'nonsense' }), /FACTORY_OUTBOUND_HTTPS_PROXY is invalid/);
});

test('flag set: an https call goes via the proxy (CONNECT), plain http stays direct; no credentials are logged', async () => {
  const connects: string[] = [];
  const proxy = net.createServer((sock) => {
    sock.once('data', (buf) => {
      connects.push(buf.toString().split('\r\n')[0]);
      sock.end('HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n');
    });
  });
  const direct = http.createServer((_req, res) => res.end('direct-ok'));
  await Promise.all([new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r)), new Promise<void>((r) => direct.listen(0, '127.0.0.1', r))]);
  const proxyPort = (proxy.address() as AddressInfo).port;
  const directPort = (direct.address() as AddressInfo).port;
  const logged: string[] = [];
  const globalBefore = getGlobalDispatcher();
  try {
    const url = parseOutboundProxy({ [OUTBOUND_PROXY_ENV]: `http://user:s3cret@127.0.0.1:${proxyPort}` });
    assert.ok(url);
    const dispatcher = createOutboundProxyDispatcher(url);
    logged.push(JSON.stringify(installOutboundProxy({ [OUTBOUND_PROXY_ENV]: `http://user:s3cret@127.0.0.1:${proxyPort}` }, (l) => logged.push(l))?.host));
    await assert.rejects(undiciFetch('https://third-party.example/v1/thing', { dispatcher }));
    assert.deepEqual(connects, ['CONNECT third-party.example:443 HTTP/1.1']);
    const res = await undiciFetch(`http://127.0.0.1:${directPort}/`, { dispatcher });
    assert.equal(await res.text(), 'direct-ok');
    assert.equal(connects.length, 1);
    assert.ok(!logged.join('\n').includes('s3cret'));
    await dispatcher.close();
  } finally {
    setGlobalDispatcher(globalBefore);
    proxy.close();
    direct.close();
  }
});

// Depends on the node 22 runtime image (node:22-alpine, built-in undici 6): global fetch dispatches through the
// Symbol.for('undici.globalDispatcher.1') slot that undici 6's setGlobalDispatcher sets. Newer Node lines (built-in undici 8)
// read a different slot, so the test is skipped there; revisit the dependency when the runtime image moves past node 22.
const builtInUndiciMajor = Number((process.versions as Record<string, string>).undici?.split('.')[0]);
test('installOutboundProxy changes the global fetch the control plane uses', { skip: builtInUndiciMajor > 6 && `built-in undici ${process.versions.undici} does not read undici 6's global dispatcher slot` }, async () => {
  const connects: string[] = [];
  const proxy = net.createServer((sock) => {
    sock.once('data', (buf) => {
      connects.push(buf.toString().split('\r\n')[0]);
      sock.end('HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n');
    });
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  const before = getGlobalDispatcher();
  try {
    installOutboundProxy({ [OUTBOUND_PROXY_ENV]: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}` }, () => {});
    await assert.rejects(globalThis.fetch('https://third-party.example/v1/thing'));
    assert.deepEqual(connects, ['CONNECT third-party.example:443 HTTP/1.1']);
  } finally {
    setGlobalDispatcher(before);
    proxy.close();
  }
});

test('flag unset: loading the module and installing leaves the undici global dispatcher slot empty', () => {
  const code = `
    const m = await import(${JSON.stringify(new URL('./outbound-proxy.ts', import.meta.url).href)});
    m.installOutboundProxy({}, () => {});
    console.log(JSON.stringify({ slot: typeof globalThis[Symbol.for('undici.globalDispatcher.1')] }));
  `;
  const env = { ...process.env };
  delete env[OUTBOUND_PROXY_ENV];
  const run = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], { env, encoding: 'utf8', cwd: new URL('..', import.meta.url) });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout.trim().split('\n').pop() as string), { slot: 'undefined' });
});
