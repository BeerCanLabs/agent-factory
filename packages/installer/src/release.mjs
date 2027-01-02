// Published factory releases: signed release-manifest.json, landing-zone tarball, and image pins.
// An adopter install with no named release and no checkout uses the latest published release,
// including a prerelease. GitHub's /releases/latest URL ignores prereleases, so discovery lists
// published releases and then trusts only the minisign-signed manifest.
import { existsSync, readFileSync } from 'node:fs';
import { bundledModuleDir } from './terraform.mjs';
import { compareVersions, verifyMinisign } from '@beercanlabs/factory-release-feed';
import { RELEASE_PUBLIC_KEYS } from './update.mjs';
import { GCP_MODULE_PATH } from './gcp.mjs';

export const RELEASES_API = 'https://api.github.com/repos/BeerCanLabs/agent-factory/releases?per_page=20';
export const releaseAssetUrl = (tag, name) => `https://github.com/BeerCanLabs/agent-factory/releases/download/${tag}/${name}`;

const tagFor = (version) => (String(version).startsWith('v') ? String(version) : `v${version}`);

async function fetchBuf(url, fetchImpl) {
  if (!/^https:\/\//.test(url)) throw new Error(`refusing non-HTTPS URL ${url}`);
  const res = await fetchImpl(url, { redirect: 'follow', headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'beercanlabs-factory-installer' } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Newest published GitHub release, including a prerelease. Drafts are skipped. */
export async function latestPublishedTag({ fetchImpl = globalThis.fetch } = {}) {
  const body = await fetchBuf(RELEASES_API, fetchImpl);
  const releases = JSON.parse(body.toString('utf8'));
  if (!Array.isArray(releases)) throw new Error('GitHub releases list was not an array');
  const published = releases.find((r) => r && r.draft !== true && r.tag_name);
  if (!published) throw new Error('no published factory release is available');
  return published.tag_name;
}

/** Download and verify release-manifest.json for one tag. Unsigned or tampered manifests are refused. */
export async function fetchReleaseManifest(tag, { fetchImpl = globalThis.fetch, keys = RELEASE_PUBLIC_KEYS } = {}) {
  if (!keys.length) throw new Error('no release public key is embedded in this build; refusing to trust the release manifest');
  return readUpgradeManifest(releaseAssetUrl(tag, 'release-manifest.json'), { fetchImpl, keys });
}

const RELEASE_IMAGES = ['control_plane_image', 'gatekeeper_egress_image', 'gatekeeper_ingress_image', 'console_image'];

/** BR4, RT1: a manifest names every platform image and the module by digest. The shared runtime also has its commit tag. */
export function checkManifest(manifest) {
  const problems = [];
  const need = (ok, what) => { if (!ok) problems.push(what); };
  need(manifest?.version, 'version');
  need(/^https:\/\//.test(manifest?.module_url || ''), 'module_url (https)');
  need(/^[0-9a-f]{64}$/.test(manifest?.module_sha256 || ''), 'module_sha256');
  const images = manifest?.images || {};
  for (const k of RELEASE_IMAGES) need(/@sha256:[0-9a-f]{64}$/.test(images[k] || ''), `images.${k} by digest`);
  // RT10: a release from before workspaces names none.
  if (images.workspace_image !== undefined) need(/@sha256:[0-9a-f]{64}$/.test(images.workspace_image), 'images.workspace_image by digest');
  need(/:[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(images.shared_runtime_image || ''), 'images.shared_runtime_image');
  need(/^sha256:[0-9a-f]{64}$/.test(images.shared_runtime_digest || ''), 'images.shared_runtime_digest');
  if (problems.length) throw new Error(`the release manifest does not name ${problems.join(', ')}; nothing was changed`);
  return manifest;
}

/**
 * Read a release manifest from an https URL or a file, with its signature beside it (`<source>.minisig`). A manifest from a
 * release's own URL must be of that release: a signature says who made a manifest, not which one was asked for (BR4).
 */
export async function readUpgradeManifest(source, { fetchImpl = globalThis.fetch, keys = RELEASE_PUBLIC_KEYS } = {}) {
  if (!keys.length) throw new Error('no release public key is embedded in this build; refusing to trust the release manifest');
  const remote = /^https:\/\//.test(source);
  if (!remote && !existsSync(`${source}.minisig`)) throw new Error(`the release manifest must be signed: ${source}.minisig is missing`);
  const read = (from) => (remote ? fetchBuf(from, fetchImpl) : readFileSync(from));
  const [body, sig] = await Promise.all([read(source), read(`${source}.minisig`)]);
  verifyMinisign(body, sig.toString('utf8'), keys);
  const manifest = JSON.parse(body.toString('utf8'));
  const asked = /\/releases\/download\/v?([^/]+)\//.exec(remote ? source : '')?.[1];
  if (asked && asked !== manifest?.version) throw new Error(`asked for ${asked}, but the signed manifest there names ${manifest?.version}; nothing was changed`);
  return checkManifest(manifest);
}

/** BR4: an older release is installed only when the operator says so. `than` is what it is compared with. */
export function refuseDowngrade(rec, manifest, { allow = false, than = rec.release?.version } = {}) {
  if (allow || !than || compareVersions(manifest.version, than) >= 0) return;
  throw new Error(`release ${manifest.version} is older than ${than}; pass --allow-downgrade to use it anyway. Nothing was changed.`);
}

export function applyReleaseManifest(rec, manifest) {
  rec.release = {
    version: manifest.version,
    module_url: manifest.module_url,
    module_sha256: manifest.module_sha256,
    module_path: manifest.module_paths?.[rec.cloud] || manifest.module_path || (rec.cloud === 'gcp' ? GCP_MODULE_PATH : 'landing-zones/aws'),
  };
  rec.images = { ...(manifest.images || {}), ...(rec.images || {}) };
  return rec;
}

/**
 * Fill rec.release from the latest published signed release when the adopter did not name one.
 * A --module-dir, an answers-file module_url, or a factory checkout keeps today's behaviour.
 */
export async function ensureInstallRelease(rec, { moduleDir, fetchImpl = globalThis.fetch, keys = RELEASE_PUBLIC_KEYS, say = () => {}, preferBundled = true, cliVersion, allowDowngrade = false } = {}) {
  if (moduleDir) return rec;
  if (rec.release?.module_url) return rec;
  if (preferBundled && bundledModuleDir(rec.cloud)) return rec;
  const tag = rec.release?.version ? tagFor(rec.release.version) : await latestPublishedTag({ fetchImpl });
  const manifest = await fetchReleaseManifest(tag, { fetchImpl, keys });
  // The list of releases is not signed: the newest one it offers may not be older than the installer reading it.
  if (!rec.release?.version) refuseDowngrade(rec, manifest, { allow: allowDowngrade, than: cliVersion });
  applyReleaseManifest(rec, manifest);
  say(`Using published factory release ${manifest.version}.`);
  return rec;
}
