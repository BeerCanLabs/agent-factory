// DESIGN_AUTHORITY.md §6.12 A2 (GAP-523): limits count by the address the factory's own proxies report.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AddressLimit, PendingTable, clientAddress, trustedProxyCountFromEnv } from './client-address.js';

const req = (xff?: string, socket = '10.1.1.1') => ({ headers: xff === undefined ? {} : { 'x-forwarded-for': xff }, socket: { remoteAddress: socket } }) as never;

describe('A2 clientAddress', () => {
  it('takes the entry the outermost trusted proxy wrote, whatever the client sent', () => {
    for (const sent of ['', '1.1.1.1, ', '1.1.1.1, 2.2.2.2, 3.3.3.3, ']) {
      assert.equal(clientAddress(req(`${sent}203.0.113.9`), 1), '203.0.113.9');
      assert.equal(clientAddress(req(`${sent}203.0.113.9, 172.16.0.1`), 2), '203.0.113.9');
      assert.equal(clientAddress(req(`${sent}203.0.113.9`), 0), '10.1.1.1', 'with no proxy the header is only the client\'s word');
    }
  });

  it('uses the connection when the chain is shorter than the proxies configured', () => {
    assert.equal(clientAddress(req(), 1), '10.1.1.1');
    assert.equal(clientAddress(req('203.0.113.9'), 2), '10.1.1.1');
    assert.equal(clientAddress(req(' , '), 1), '10.1.1.1');
    assert.equal(clientAddress(req(undefined, ''), 1), 'unknown');
  });

  it('gives one client one key: ports, mapped addresses and the rest of an IPv6 /64', () => {
    for (const a of ['203.0.113.9:4411', '::ffff:203.0.113.9', ' 203.0.113.9 ']) assert.equal(clientAddress(req(a), 1), '203.0.113.9', a);
    for (const a of ['2001:db8:1:2::1', '2001:DB8:1:2:ffff:ffff:ffff:ffff', '[2001:db8:1:2::9]:443', '2001:0db8:0001:0002:0:0:0:5', '2001:db8:1:2:0:0:1.2.3.4']) assert.equal(clientAddress(req(a), 1), '2001:db8:1:2::/64', a);
    assert.equal(clientAddress(req('2001:db8::1'), 1), '2001:db8:0:0::/64');
    assert.equal(clientAddress(req('::1'), 1), '0:0:0:0::/64');
  });

  it('reads the number of proxies from the environment and refuses anything else', () => {
    assert.equal(trustedProxyCountFromEnv({}), 1);
    assert.equal(trustedProxyCountFromEnv({ FACTORY_TRUSTED_PROXY_COUNT: ' 2 ' }), 2);
    assert.equal(trustedProxyCountFromEnv({ FACTORY_TRUSTED_PROXY_COUNT: '0' }), 0);
    for (const bad of ['-1', '9', '1.5', 'one', '10']) assert.throws(() => trustedProxyCountFromEnv({ FACTORY_TRUSTED_PROXY_COUNT: bad }), /FACTORY_TRUSTED_PROXY_COUNT/);
  });
});

describe('AddressLimit', () => {
  it('limits one client and everyone together; a refusal uses up nothing; the window passes', () => {
    let t = 0;
    const l = new AddressLimit({ windowMs: 1000, perAddress: 2, total: 3 }, () => t);
    assert.deepEqual([l.allow('a'), l.allow('a'), l.allow('a'), l.allow('a')], [true, true, false, false]);
    assert.deepEqual([l.allow('b'), l.allow('c')], [true, false]);
    t = 1001;
    assert.deepEqual([l.allow('a'), l.allow('c')], [true, true]);
  });
});

describe('PendingTable', () => {
  it('a busy client loses its own oldest entries, never another person\'s', () => {
    let t = 0;
    const p = new PendingTable<{ expiresAt: number; n: number }>(6, 4, () => t);
    p.set('mine', { expiresAt: 100, n: 0 }, 'me');
    for (let i = 0; i < 50; i++) p.set(`x${i}`, { expiresAt: 100, n: i }, 'busy');
    assert.equal(p.size, 5);
    for (let i = 0; i < 50; i++) p.set(`y${i}`, { expiresAt: 100, n: i }, 'busy-2');
    assert.equal(p.size, 6);
    assert.equal(p.get('mine')?.n, 0);
    assert.ok(p.get('y49'));
    t = 101;
    p.set('late', { expiresAt: 200, n: 1 }, 'me');
    assert.equal(p.size, 1, 'expired entries go first');
  });
});
