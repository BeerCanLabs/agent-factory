import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EchoGuard } from './echo-guard.js';

const SECRET = 'sk-Live/abc+123=="q"xyz';

describe('S1 the credential sent with a request does not come back (GAP-476)', () => {
  it('finds it whole, encoded, and split at every byte', () => {
    const b64 = (pre: string, post: string) => Buffer.from(`${pre}${SECRET}${post}`).toString('base64');
    const forms = [SECRET, encodeURIComponent(SECRET), JSON.stringify(SECRET), Buffer.from(SECRET).toString('hex'), b64('', ''), b64('a', ''), b64('ab', 'c'), b64('user:', '\n'), Buffer.from(SECRET).toString('base64url')];
    for (const f of forms) {
      const text = Buffer.from(`{"auth":"${f}","more":1}`);
      for (let i = 0; i <= text.length; i++) {
        const g = new EchoGuard([SECRET]);
        const parts = [g.push(text.subarray(0, i))];
        if (parts[0]) parts.push(g.push(text.subarray(i)));
        assert.ok(parts.includes(undefined), `${f} split at ${i}`);
        const out = Buffer.concat(parts.filter((p): p is Buffer => p !== undefined)).toString();
        assert.ok(!out.includes(f), `sent at ${i}`);
      }
    }
  });
  it('passes everything else through unchanged, at once', () => {
    const g = new EchoGuard([SECRET]);
    const text = 'data: {"a":1}\n\nsk-Liv and sk-Live/ab, then done sk-L';
    let out = '';
    for (const c of text) out += g.push(Buffer.from(c))!.toString();
    out += g.flush().toString();
    assert.equal(out, text);
    assert.equal(g.push(Buffer.from('data: x\n\n'))!.toString(), 'data: x\n\n', 'an event is not held back');
  });
  it('watches nothing without a secret, or for one too short to be told from ordinary text', () => {
    assert.equal(new EchoGuard([]).watching, false);
    assert.equal(new EchoGuard(['abc']).watching, false);
  });
});
