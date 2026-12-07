#!/usr/bin/env node
// feed.mjs <previous releases.json|-> <version> <channel> <base-url> <packages.json> <out releases.json>
// Adds this release (platform URLs, sha256 and each package's .minisig) to the feed. Sign the result with sign.mjs.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { basename } from 'node:path';
import { validateFeed, compareVersions } from '../../packages/release-feed/src/index.mjs';

const [prev, version, channel, baseUrl, pkgs, out] = process.argv.slice(2);
if (!out) { console.error('usage: feed.mjs <prev|-> <version> <stable|beta> <https base url> <packages.json> <out>'); process.exit(2); }
if (!/^https:\/\//.test(baseUrl)) throw new Error('base url must be https');
const feed = prev !== '-' && existsSync(prev) ? JSON.parse(readFileSync(prev, 'utf8')) : { schema: 1, product: 'factory-cli', channels: {}, releases: [] };
const packages = JSON.parse(readFileSync(pkgs, 'utf8'));
const installer = JSON.parse(readFileSync(new URL('../../packages/installer/package.json', import.meta.url), 'utf8'));
const platforms = Object.fromEntries(Object.entries(packages).map(([p, { file, sha256 }]) => [p, { url: `${baseUrl.replace(/\/$/, '')}/${basename(file)}`, sha256, signature: readFileSync(`${file}.minisig`, 'utf8') }]));
feed.releases = feed.releases.filter((r) => r.version !== version);
feed.releases.push({
  version, channel, published_at: new Date().toISOString(),
  min_cli_version: process.env.FACTORY_MIN_CLI_VERSION || '0.1.0',
  factory_release: process.env.FACTORY_RELEASE_RANGE || `>=${version.split('-')[0]}`,
  config_schema: installer.configSchema ?? 1,
  platforms,
});
feed.releases.sort((a, b) => compareVersions(b.version, a.version));
feed.channels = { ...(feed.channels || {}), [channel]: version };
feed.generated_at = new Date().toISOString();
const errs = validateFeed(feed);
if (errs.length) throw new Error(errs.join('; '));
writeFileSync(out, JSON.stringify(feed, null, 2) + '\n');
console.log(`feed: ${feed.releases.length} releases; ${channel} -> ${version}`);
