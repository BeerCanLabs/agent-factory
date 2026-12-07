// Release feed (releases.json) + minisign verification. Shared by the factory CLI updater and a future windowed app
// (Tauri's updater verifies the same minisign signatures over the same artifacts).
//
// releases.json (signed: releases.json.minisig sits next to it):
// {
//   "schema": 1,
//   "product": "factory-cli",
//   "generated_at": "2026-12-07T06:00:00Z",
//   "channels": { "stable": "0.2.0", "beta": "0.3.0-beta.1" },
//   "releases": [{
//     "version": "0.2.0", "channel": "stable", "published_at": "...", "notes_url": "https://...",
//     "min_cli_version": "0.1.0",             // oldest CLI that can update straight to this one
//     "factory_release": ">=1.42.0 <2.0.0",   // landing-zone/image releases this CLI can install and upgrade
//     "config_schema": 1,                      // deployment record schema this CLI writes
//     "platforms": { "darwin-arm64": { "url": "https://.../factory-0.2.0-darwin-arm64.tar.gz", "sha256": "<hex>", "signature": "<minisig text>" }, ... }
//   }]
// }
import { createHash, createPublicKey, createPrivateKey, verify as edVerify, sign as edSign, generateKeyPairSync } from 'node:crypto';

export const PLATFORMS = ['darwin-arm64', 'darwin-x64', 'linux-x64', 'win-x64'];

export function currentPlatform(p = process.platform, a = process.arch) {
  const os = p === 'win32' ? 'win' : p;
  return `${os}-${a}`;
}

// ---- semver (enough for x.y.z and x.y.z-pre.n) -------------------------------------------------------------------
export function parseVersion(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(v).trim());
  if (!m) throw new Error(`bad version ${v}`);
  return { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? m[4].split('.') : [] };
}
export function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b);
  for (const k of ['major', 'minor', 'patch']) if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i], q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
    if (pn && qn && +p !== +q) return +p < +q ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return 0;
}
/** Range like ">=1.2.0 <2.0.0" (space-separated comparators, all must hold). Empty/undefined matches anything. */
export function satisfies(v, range) {
  if (!range || range === '*') return true;
  return range.trim().split(/\s+/).every((c) => {
    const m = /^(>=|<=|>|<|=)?(.+)$/.exec(c);
    const r = compareVersions(v, m[2]);
    switch (m[1] || '=') { case '>=': return r >= 0; case '<=': return r <= 0; case '>': return r > 0; case '<': return r < 0; default: return r === 0; }
  });
}

// ---- feed ----------------------------------------------------------------------------------------------------------
export function validateFeed(feed) {
  const e = [];
  if (!feed || feed.schema !== 1) e.push('feed.schema must be 1');
  if (!Array.isArray(feed?.releases)) e.push('feed.releases must be an array');
  for (const r of feed?.releases || []) {
    try { parseVersion(r.version); } catch { e.push(`bad release version ${r.version}`); }
    if (!['stable', 'beta'].includes(r.channel)) e.push(`${r.version}: channel must be stable or beta`);
    for (const [p, a] of Object.entries(r.platforms || {})) {
      if (!PLATFORMS.includes(p)) e.push(`${r.version}: unknown platform ${p}`);
      if (!/^https:\/\//.test(a.url || '')) e.push(`${r.version}/${p}: url must be https`);
      if (!/^[0-9a-f]{64}$/.test(a.sha256 || '')) e.push(`${r.version}/${p}: sha256 missing`);
      if (!a.signature) e.push(`${r.version}/${p}: signature missing`);
    }
  }
  return e;
}

/** Newest release on `channel` (beta also sees stable) newer than `current`, installable from `current` on `platform`. */
export function selectUpdate(feed, { current, channel = 'stable', platform = currentPlatform() }) {
  const allowed = channel === 'beta' ? ['stable', 'beta'] : ['stable'];
  const candidates = feed.releases
    .filter((r) => allowed.includes(r.channel) && r.platforms?.[platform] && compareVersions(r.version, current) > 0)
    .filter((r) => !r.min_cli_version || compareVersions(current, r.min_cli_version) >= 0)
    .sort((a, b) => compareVersions(b.version, a.version));
  return candidates[0];
}

// ---- minisign (Ed25519). Formats: https://jedisct1.github.io/minisign/ ------------------------------------------
// public key: base64("Ed" + keyId[8] + pk[32]); signature line 2: base64(alg[2] + keyId[8] + sig[64]),
// alg "Ed" = signature over the message, "ED" = over BLAKE2b-512(message). Line 4: base64(global sig over sig+trusted comment).
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export function parsePublicKey(text) {
  const line = String(text).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('untrusted comment:')).pop();
  const raw = Buffer.from(line, 'base64');
  if (raw.length !== 42 || raw.subarray(0, 2).toString() !== 'Ed') throw new Error('not a minisign Ed25519 public key');
  return { keyId: raw.subarray(2, 10), key: createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw.subarray(10)]), format: 'der', type: 'spki' }) };
}

export function parseSignature(text) {
  const lines = String(text).split(/\r?\n/);
  if (!lines[0]?.startsWith('untrusted comment:')) throw new Error('signature: missing untrusted comment');
  const sig = Buffer.from(lines[1].trim(), 'base64');
  if (sig.length !== 74) throw new Error('signature: bad length');
  const trusted = lines[2]?.startsWith('trusted comment: ') ? lines[2].slice('trusted comment: '.length) : undefined;
  const global = lines[3] ? Buffer.from(lines[3].trim(), 'base64') : undefined;
  return { alg: sig.subarray(0, 2).toString(), keyId: sig.subarray(2, 10), sig: sig.subarray(10), trusted, global };
}

/** Throws unless `signatureText` is a valid minisign signature of `message` by one of `publicKeys`. Returns the trusted comment. */
export function verifyMinisign(message, signatureText, publicKeys) {
  const s = parseSignature(signatureText);
  const pk = (Array.isArray(publicKeys) ? publicKeys : [publicKeys]).map((k) => (typeof k === 'string' ? parsePublicKey(k) : k)).find((k) => k.keyId.equals(s.keyId));
  if (!pk) throw new Error('signature: made by an unknown key');
  const data = s.alg === 'ED' ? createHash('blake2b512').update(message).digest() : s.alg === 'Ed' ? Buffer.from(message) : null;
  if (!data) throw new Error(`signature: unsupported algorithm ${s.alg}`);
  if (!edVerify(null, data, pk.key, s.sig)) throw new Error('signature: verification failed');
  if (s.trusted === undefined || !s.global) throw new Error('signature: missing trusted comment');
  if (!edVerify(null, Buffer.concat([s.sig, Buffer.from(s.trusted)]), pk.key, s.global)) throw new Error('signature: trusted comment verification failed');
  return s.trusted;
}

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

/** Verify a downloaded platform artifact: sha256 from the (already verified) feed, then its own minisign signature. */
export function verifyArtifact(buf, asset, publicKeys) {
  const got = sha256Hex(buf);
  if (got !== asset.sha256) throw new Error(`artifact sha256 mismatch: expected ${asset.sha256}, got ${got}`);
  return verifyMinisign(buf, asset.signature, publicKeys);
}

// ---- signing (release pipeline and tests) ------------------------------------------------------------------------
export function generateKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const keyId = createHash('sha256').update(publicKey.export({ format: 'der', type: 'spki' })).digest().subarray(0, 8);
  const pkRaw = publicKey.export({ format: 'der', type: 'spki' }).subarray(SPKI_PREFIX.length);
  const skSeed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(PKCS8_PREFIX.length);
  return {
    publicKey: `untrusted comment: factory release public key\n${Buffer.concat([Buffer.from('Ed'), keyId, pkRaw]).toString('base64')}\n`,
    secretKey: JSON.stringify({ keyId: keyId.toString('hex'), seed: skSeed.toString('base64') }),
  };
}

/** minisign-compatible prehashed ("ED") signature. secretKey is generateKeyPair().secretKey (kept in CI secrets). */
export function signMinisign(message, secretKey, trustedComment = `timestamp:${Math.floor(Date.now() / 1000)}`) {
  const { keyId, seed } = JSON.parse(secretKey);
  const key = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, Buffer.from(seed, 'base64')]), format: 'der', type: 'pkcs8' });
  const id = Buffer.from(keyId, 'hex');
  const sig = edSign(null, createHash('blake2b512').update(message).digest(), key);
  const global = edSign(null, Buffer.concat([sig, Buffer.from(trustedComment)]), key);
  return `untrusted comment: signature from factory release key\n${Buffer.concat([Buffer.from('ED'), id, sig]).toString('base64')}\ntrusted comment: ${trustedComment}\n${global.toString('base64')}\n`;
}
