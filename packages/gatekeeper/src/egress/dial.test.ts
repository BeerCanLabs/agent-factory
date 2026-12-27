import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AddressRefusedError, addressProblem, hostGranted, isAddressLiteral, parseAuthority, parseHostGrant, pinned, resolveChecked } from './dial.js';

describe('E1 which addresses a connection may reach', () => {
  it('public addresses are allowed; private and loopback ones only where private is', () => {
    for (const a of ['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808']) assert.equal(addressProblem(a), undefined, a);
    for (const a of ['10.0.0.1', '127.0.0.1', '172.16.0.1', '192.168.1.1', '100.64.0.1', '::1', 'fc00::1', 'fd12::1', '::ffff:10.0.0.1', '::ffff:7f00:1', '64:ff9b::a00:1', '2002:a00:1::']) {
      assert.equal(addressProblem(a), 'private_address', a);
      assert.equal(addressProblem(a, 'private'), undefined, a);
    }
  });
  it('link-local and metadata addresses are never allowed', () => {
    for (const a of ['169.254.169.254', '169.254.170.2', '0.0.0.0', '::', 'fe80::1', 'fe80::1%eth0', 'fd00:ec2::254', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe', '224.0.0.1', '255.255.255.255', '100.100.100.200']) {
      assert.equal(addressProblem(a, 'private'), 'link_local_or_metadata', a);
    }
    assert.equal(addressProblem('example.com'), 'not_an_address');
  });
  it('recognises every spelling of an address literal', () => {
    for (const h of ['127.0.0.1', '127.1', '2130706433', '0x7f000001', '0x7f.1', '[::1]', '::1', '169.254.169.254.']) assert.equal(isAddressLiteral(h), true, h);
    for (const h of ['example.com', '1.example.com', 'a1', 'x0x1.com']) assert.equal(isAddressLiteral(h), false, h);
  });
});

describe('E1 host grants', () => {
  it('a grant is a name or a wildcard under one, never * or an address', () => {
    assert.deepEqual(parseHostGrant('API.Example.com'), { host: 'api.example.com', wildcard: false, port: 443 });
    assert.deepEqual(parseHostGrant('*.example.com:8443'), { host: 'example.com', wildcard: true, port: 8443 });
    for (const bad of ['*', '*.com', '*:443', '10.0.0.1', '169.254.170.2', '[::1]', '::1', '2130706433', '0x7f.1', 'https://a.com', 'a.com/x', 'a b', '', 'a.com:0', 'a.com:70000', 'a*.com', 'u@a.com']) assert.equal(parseHostGrant(bad), undefined, bad);
  });
  it('covers port 443 only unless it names another', () => {
    assert.equal(hostGranted(['a.example.com'], 'A.example.com.', 443), true);
    assert.equal(hostGranted(['a.example.com'], 'a.example.com', 22), false);
    assert.equal(hostGranted(['a.example.com:22'], 'a.example.com', 22), true);
    assert.equal(hostGranted(['a.example.com:22'], 'a.example.com', 443), false);
    assert.equal(hostGranted(['*.example.com'], 'example.com', 443), true);
    assert.equal(hostGranted(['*.example.com'], 'badexample.com', 443), false);
    assert.equal(hostGranted(['*', '127.0.0.1'], '127.0.0.1', 443), false);
    assert.equal(hostGranted(undefined, 'a.example.com', 443), false);
  });
  it('parses a CONNECT authority', () => {
    assert.deepEqual(parseAuthority('Example.com:8443'), { host: 'example.com', port: 8443 });
    assert.deepEqual(parseAuthority('example.com'), { host: 'example.com', port: 443 });
    assert.deepEqual(parseAuthority('[::1]:443'), { host: '::1', port: 443 });
    for (const bad of ['', 'a:b', 'a:1:2', 'a:0', 'a:99999', 'http://a', 'a/b:443', undefined]) assert.equal(parseAuthority(bad), undefined, String(bad));
  });
});

describe('E1 the address that was checked is the one used', () => {
  it('refuses a name when any of its addresses is refused', async () => {
    const resolve = async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }];
    await assert.rejects(resolveChecked('a.example.com', 'public', resolve), (e) => e instanceof AddressRefusedError && e.reason === 'private_address');
    assert.equal((await resolveChecked('a.example.com', 'private', resolve)).length, 2);
    await assert.rejects(resolveChecked('169.254.169.254', 'private'), AddressRefusedError);
    await assert.rejects(resolveChecked('gone.example.com', 'public', async () => []), /ENOTFOUND/);
  });
  it('a pinned lookup never resolves again', async () => {
    const lookup = pinned([{ address: '8.8.8.8', family: 4 }]);
    const one = await new Promise((r) => lookup('changed.example.com', {}, (_e, a, f) => r([a, f])));
    assert.deepEqual(one, ['8.8.8.8', 4]);
    const all = await new Promise((r) => lookup('changed.example.com', { all: true }, (_e, a) => r(a)));
    assert.deepEqual(all, [{ address: '8.8.8.8', family: 4 }]);
  });
});
