// Self-update: signed release feed, verified per-platform packages, versioned installs with an atomic `current`
// symlink and one-step rollback. Never touches the config store except to back it up before a schema migration.
// Updating the app never redeploys infrastructure.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, symlinkSync, readlinkSync, readdirSync, cpSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { validateFeed, selectUpdate, verifyMinisign, verifyArtifact, compareVersions, currentPlatform } from '@beercanlabs/factory-release-feed';
import { HOME as CONFIG_HOME, SCHEMA_VERSION } from './config.mjs';
import { run } from './exec.mjs';

// Release signing public key(s) (minisign Ed25519). Rotation: ship the new key next to the old one for one release.
export const RELEASE_PUBLIC_KEYS = (process.env.FACTORY_RELEASE_PUBKEY ? [process.env.FACTORY_RELEASE_PUBKEY] : []).concat([
  // factory release key 1 (generated 2026-12-07 with scripts/release/keygen.mjs; secret key in the publisher's
  // Secret Manager, named by the GCP_SIGNING_KEY_SECRET repository variable).
  'untrusted comment: factory release public key\nRWQTq5R00QDYz0KXObREZkcHNThWUlKi1PdV+Vt5ZdPhoKV1E8JO7yDZ\n',
]);
export const DEFAULT_FEED = 'https://github.com/BeerCanLabs/agent-factory/releases/latest/download/releases.json';
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function paths(env = process.env) {
  const data = env.FACTORY_DATA_HOME || join(env.XDG_DATA_HOME || join(env.HOME || homedir(), '.local', 'share'), 'beercanlabs-factory');
  return { data, versions: join(data, 'versions'), current: join(data, 'current'), previous: join(data, 'previous'), staging: join(data, 'staging'), cache: join(data, 'update-check.json') };
}

const settings = () => {
  try { return JSON.parse(readFileSync(join(CONFIG_HOME, 'update.json'), 'utf8')); } catch { return {}; }
};

async function fetchText(url, fetchImpl = fetch) {
  if (!/^https:\/\//.test(url)) throw new Error(`refusing non-HTTPS URL ${url}`);
  const r = await fetchImpl(url, { redirect: 'follow' });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
}

/** Download releases.json + releases.json.minisig and verify before parsing anything else. */
export async function fetchFeed({ feedUrl = settings().feed || DEFAULT_FEED, keys = RELEASE_PUBLIC_KEYS, fetchImpl } = {}) {
  if (!keys.length) throw new Error('no release public key is embedded in this build; refusing to trust the feed');
  const [body, sig] = await Promise.all([fetchText(feedUrl, fetchImpl), fetchText(`${feedUrl}.minisig`, fetchImpl)]);
  verifyMinisign(body, sig.toString('utf8'), keys);
  const feed = JSON.parse(body.toString('utf8'));
  const errs = validateFeed(feed);
  if (errs.length) throw new Error(`release feed invalid: ${errs.join('; ')}`);
  return feed;
}

/** At most once per 24h (cached). Returns the newer release or undefined. Never throws. */
export async function checkForUpdate({ current, force = false, channel = settings().channel || 'stable', env = process.env, now = Date.now(), ...o } = {}) {
  const p = paths(env);
  try {
    if (!force && existsSync(p.cache)) {
      const c = JSON.parse(readFileSync(p.cache, 'utf8'));
      if (now - c.checkedAt < CHECK_INTERVAL_MS && c.current === current) return c.latest || undefined;
    }
    const feed = await fetchFeed(o);
    const latest = selectUpdate(feed, { current, channel });
    mkdirSync(p.data, { recursive: true });
    writeFileSync(p.cache, JSON.stringify({ checkedAt: now, current, latest: latest ? { version: latest.version, channel: latest.channel, notes_url: latest.notes_url } : null }));
    return latest;
  } catch (e) {
    if (force) throw e;
    return undefined;
  }
}

/** Download -> staging -> verify (sha256 + minisign) -> versions/<v> -> atomic `current` switch; keeps `previous`. */
export async function installUpdate({ current, channel = settings().channel || 'stable', env = process.env, platform = currentPlatform(), keys = RELEASE_PUBLIC_KEYS, fetchImpl, feed, say = () => {} } = {}) {
  feed = feed || (await fetchFeed({ keys, fetchImpl }));
  const rel = selectUpdate(feed, { current, channel, platform });
  if (!rel) return { updated: false, version: current };
  const asset = rel.platforms[platform];
  const p = paths(env);
  mkdirSync(p.staging, { recursive: true });
  mkdirSync(p.versions, { recursive: true });
  say(`downloading ${rel.version} for ${platform}`);
  const buf = await fetchText(asset.url, fetchImpl);
  verifyArtifact(buf, asset, keys);
  const stage = join(p.staging, `${rel.version}-${process.pid}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const tgz = join(stage, 'pkg.tar.gz');
  writeFileSync(tgz, buf);
  run('tar', ['-xzf', tgz, '-C', stage]);
  rmSync(tgz);
  const dest = join(p.versions, rel.version);
  rmSync(dest, { recursive: true, force: true });
  renameSync(stage, dest);
  migrateConfigStore(rel.config_schema, { say });
  switchCurrent(p, dest);
  return { updated: true, version: rel.version, from: current };
}

/** Atomic: new symlink beside `current`, then rename over it. The old target becomes `previous`. */
export function switchCurrent(p, target) {
  let old;
  try { if (lstatSync(p.current).isSymbolicLink()) old = readlinkSync(p.current); } catch { /* first install */ }
  const tmp = `${p.current}.tmp-${process.pid}`;
  rmSync(tmp, { force: true });
  symlinkSync(target, tmp);
  renameSync(tmp, p.current);
  if (old && old !== target) {
    const ptmp = `${p.previous}.tmp-${process.pid}`;
    rmSync(ptmp, { force: true });
    symlinkSync(old, ptmp);
    renameSync(ptmp, p.previous);
  }
  // Keep current, previous and nothing older.
  const keep = new Set([target, old].filter(Boolean));
  for (const v of existsSync(p.versions) ? readdirSync(p.versions) : []) if (!keep.has(join(p.versions, v))) rmSync(join(p.versions, v), { recursive: true, force: true });
}

export function rollback(env = process.env) {
  const p = paths(env);
  if (!existsSync(p.previous)) throw new Error('no previous version to roll back to');
  const prev = readlinkSync(p.previous);
  const cur = readlinkSync(p.current);
  for (const [link, target] of [[p.current, prev], [p.previous, cur]]) {
    const tmp = `${link}.tmp-${process.pid}`;
    rmSync(tmp, { force: true });
    symlinkSync(target, tmp);
    renameSync(tmp, link);
  }
  return prev;
}

/** Back up the config store, then migrate records to `toSchema`. Only ever adds a backup; never deletes records. */
export function migrateConfigStore(toSchema, { say = () => {}, home = CONFIG_HOME } = {}) {
  if (!toSchema || toSchema === SCHEMA_VERSION || !existsSync(join(home, 'deployments'))) return false;
  if (toSchema < SCHEMA_VERSION) throw new Error(`release writes config schema ${toSchema}, older than this store (${SCHEMA_VERSION})`);
  const backup = join(home, 'backups', `schema-${SCHEMA_VERSION}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  cpSync(join(home, 'deployments'), backup, { recursive: true });
  say(`config store backed up to ${backup}; the new version migrates records to schema ${toSchema} on first use`);
  return backup;
}

export { compareVersions };
