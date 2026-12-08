import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error untyped ESM helper shipped with the GCP landing zone
import * as gcp from '../../../landing-zones/gcp/installer/provider.mjs';

const D = 'sha256:' + 'a'.repeat(64);
const base = () => ({
  id: 'acme-dev',
  cloud: 'gcp', environment: 'dev', base_domain: 'factory.example.com',
  gcp: { project_id: 'acme-factory-dev', region: 'us-central1' },
  ingress_cidrs: ['173.245.48.0/20'],
  release: { version: 'v1.0.0', images: { control_plane: `r/cp@${D}`, gatekeeper_ingress: `r/gi@${D}`, gatekeeper_egress: `r/ge@${D}` } },
});

describe('GCP installer provider: deployment record rules', () => {
  it('a well-formed record is valid and defaults to dual_homed egress', () => {
    assert.deepEqual(gcp.validate(base()), []);
    assert.equal(gcp.toTfvars(base()).egress_mode, 'dual_homed');
  });
  it('egress_mode none is refused without acknowledge_no_egress', () => {
    const c = { ...base(), egress_mode: 'none' };
    assert.ok(gcp.validate(c).some((e: string) => /acknowledge_no_egress/.test(e)));
    assert.deepEqual(gcp.validate({ ...c, acknowledge_no_egress: true }), []);
  });
  it('refuses /0 ingress, tag-only images and inline secret values', () => {
    assert.ok(gcp.validate({ ...base(), ingress_cidrs: ['0.0.0.0/0'] }).length);
    assert.ok(gcp.validate({ ...base(), ingress_mode: 'cloudflare', ingress_cidrs: ['0.0.0.0/0'] }).length);
    const t = base(); t.release.images.control_plane = 'r/cp:latest';
    assert.ok(gcp.validate(t).some((e: string) => /digest/.test(e)));
    assert.ok(gcp.validate({ ...base(), secrets: { discord_bot_token: 'abc123' } }).some((e: string) => /secret value/.test(e)));
    assert.deepEqual(gcp.validate({ ...base(), secrets: { discord_bot_token: 'sm://x' } }), []);
  });
  it('hostnames and DNS mode come only from the config record', () => {
    const c = { ...base(), hostnames: { auth: 'login.acme.io', api: 'api.acme.io', console: 'garrison.acme.io' }, dns: { provider: 'cloud_dns', managed_zone: 'acme-io' } };
    assert.deepEqual(gcp.validate(c), []);
    const v = gcp.toTfvars(c);
    assert.equal(v.auth_hostname, 'login.acme.io'); assert.equal(v.console_hostname, 'garrison.acme.io'); assert.equal(v.dns_provider, 'cloud_dns'); assert.equal(v.enable_console, true); assert.deepEqual(v.extra_public_hostnames, []);
    assert.deepEqual(gcp.validate({ ...base(), hostnames: { auth: 'auth.acme.io', extra: ['ok.acme.io'] } }), []);
    assert.deepEqual(gcp.validate({ ...base(), hostnames: { auth: 'a.acme.io', api: 'x.y.acme.io' } }), [], 'single-character labels are valid');
    const { id, ...noId } = base();
    assert.ok(gcp.validate(noId).some((e: string) => /deployment id/.test(e)), 'the deployment id is required when called as a library');
    assert.equal(gcp.deploymentId({ ...noId, deployment_id: 'acme-gcp' }), 'acme-gcp');
    assert.ok(gcp.validate({ ...base(), hostnames: { extra: ['bad host'] } }).some((e: string) => /hostnames\.extra\[0\]/.test(e)));
    assert.ok(gcp.validate({ ...c, dns: { provider: 'cloud_dns' } }).some((e: string) => /managed_zone/.test(e)));
  });
  it('deploys the mirrored copy of each release image by the same digest', () => {
    assert.equal(gcp.toTfvars(base()).control_plane_image, `us-central1-docker.pkg.dev/acme-factory-dev/factory-dev-platform/control-plane@${D}`);
  });
  it('the plan guard flags any delete or replace of a stateful resource', () => {
    const plan = { resource_changes: [
      { address: 'google_storage_bucket.state', type: 'google_storage_bucket', change: { actions: ['delete', 'create'] } },
      { address: 'google_compute_instance.gatekeeper_egress[0]', type: 'google_compute_instance', change: { actions: ['delete', 'create'] } },
      { address: 'google_storage_bucket.mind', type: 'google_storage_bucket', change: { actions: ['update'] } },
    ] };
    assert.deepEqual(gcp.statefulDestroys(plan), ['google_storage_bucket.state (delete+create)']);
  });
  it('the local config record must be chmod 600', () => {
    const home = mkdtempSync(join(tmpdir(), 'gcpinst-'));
    const p = gcp.configPath('t', home);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, JSON.stringify(base()));
    chmodSync(p, 0o644);
    assert.throws(() => gcp.loadDeployment('t', home), /chmod 600/);
    chmodSync(p, 0o600);
    assert.equal(gcp.loadDeployment('t', home).cloud, 'gcp');
  });

  it('apply guards the full plan before the bootstrap applies anything, and returns the DNS records', () => {
    const src = readFileSync(new URL('../../../landing-zones/gcp/installer/provider.mjs', import.meta.url), 'utf8');
    const fn = src.slice(src.indexOf('export function terraform('));
    const firstGuard = fn.indexOf('guardedPlan();');
    const bootApply = fn.indexOf("tf(['apply', '-input=false', boot]);");
    assert.ok(firstGuard > 0 && bootApply > 0 && firstGuard < bootApply, 'full-plan guard must run before the bootstrap apply');
    assert.match(fn, /return records;/);
  });

  it('ingress_mode: cloudflare and cidrs need a list, open needs none, unknown modes are refused', () => {
    assert.deepEqual(gcp.validate({ ...base(), ingress_mode: 'cloudflare' }), []);
    assert.deepEqual(gcp.validate({ ...base(), ingress_mode: 'cidrs', ingress_cidrs: ['10.0.0.0/8'] }), []);
    assert.deepEqual(gcp.validate({ ...base(), ingress_mode: 'open', ingress_cidrs: [] }), []);
    assert.ok(gcp.validate({ ...base(), ingress_mode: 'open' }).some((e) => /empty when ingress_mode is open/.test(e)));
    assert.ok(gcp.validate({ ...base(), ingress_mode: 'cloudflare', ingress_cidrs: [] }).length);
    assert.ok(gcp.validate({ ...base(), ingress_mode: 'anywhere' }).some((e) => /ingress_mode must be one of/.test(e)));
    assert.equal(gcp.toTfvars({ ...base(), ingress_mode: 'open', ingress_cidrs: [] }).ingress_mode, 'open');
  });

  it('ingress_mode has no silent default: missing mode is refused unless a legacy ingress_cidrs list is present', () => {
    const { ingress_cidrs: _drop, ...noList } = base() as Record<string, unknown>;
    assert.ok(gcp.validate(noList).some((e) => /ingress_mode is required/.test(e)));
    assert.equal(gcp.toTfvars(noList).ingress_mode, undefined);
    // Legacy record: only the earlier explicit list, read as mode cidrs.
    assert.deepEqual(gcp.validate(base()), []);
    assert.equal(gcp.toTfvars(base()).ingress_mode, 'cidrs');
  });
});
