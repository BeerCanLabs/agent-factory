// Published factory releases: signed release-manifest.json, landing-zone tarball, and image pins.
// An adopter install with no named release and no checkout uses the latest published release,
// including a prerelease. GitHub's /releases/latest URL ignores prereleases, so discovery lists
// published releases and then trusts only the minisign-signed manifest.
import { bundledModuleDir } from './terraform.mjs';
import { verifyMinisign } from '@beercanlabs/factory-release-feed';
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
  const url = releaseAssetUrl(tag, 'release-manifest.json');
  const [body, sig] = await Promise.all([fetchBuf(url, fetchImpl), fetchBuf(`${url}.minisig`, fetchImpl)]);
  verifyMinisign(body, sig.toString('utf8'), keys);
  const manifest = JSON.parse(body.toString('utf8'));
  if (!manifest?.version || !manifest?.module_url) throw new Error(`release manifest for ${tag} is missing version or module_url`);
  if (!/^https:\/\//.test(manifest.module_url)) throw new Error('release.module_url must be https');
  return manifest;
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
export async function ensureInstallRelease(rec, { moduleDir, fetchImpl = globalThis.fetch, keys = RELEASE_PUBLIC_KEYS, say = () => {}, preferBundled = true } = {}) {
  if (moduleDir) return rec;
  if (rec.release?.module_url) return rec;
  if (preferBundled && bundledModuleDir(rec.cloud)) return rec;
  const tag = rec.release?.version ? tagFor(rec.release.version) : await latestPublishedTag({ fetchImpl });
  const manifest = await fetchReleaseManifest(tag, { fetchImpl, keys });
  applyReleaseManifest(rec, manifest);
  say(`Using published factory release ${manifest.version}.`);
  return rec;
}
