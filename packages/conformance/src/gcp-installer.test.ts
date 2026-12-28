import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync, symlinkSync } from 'node:fs';
import { createPrivateKey } from 'node:crypto';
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
  it('preflight seeds each generated secret with a non-empty value, and completes a secret left without a version', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gcp-preflight-'));
    const bin = join(dir, 'bin'), out = join(dir, 'out');
    mkdirSync(bin); mkdirSync(out);
    // Fake CLIs. FACTORY_TOKEN already exists with no version (an earlier run that failed after create); the rest are new.
    const gcloud = [
      '#!/bin/sh',
      `OUT=${out}`,
      'case "$*" in',
      '  "auth list"*) echo op@example.test;;',
      '  "secrets describe factory-dev-FACTORY_TOKEN"*) exit 0;;',
      '  "secrets describe"*|"storage buckets describe"*) exit 1;;',
      '  "secrets versions list"*) exit 0;;',
      '  "secrets create"*) echo "$3" >> "$OUT/created";;',
      '  "secrets versions add"*) cat > "$OUT/$4";;',
      'esac',
      'exit 0',
    ].join('\n');
    writeFileSync(join(bin, 'gcloud'), gcloud); chmodSync(join(bin, 'gcloud'), 0o755);
    for (const b of ['terraform', 'crane']) { writeFileSync(join(bin, b), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, b), 0o755); }
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try { gcp.preflight({ ...base(), gcp: { project_id: 'acme-dev-proj', region: 'us-east1' } }); } finally { process.env.PATH = saved; }
    for (const s of gcp.GENERATED_SECRETS as string[]) {
      const v = readFileSync(join(out, `factory-dev-${s}`), 'utf8');
      // The two gatekeeper service keys are machine keys the control plane registers, which need the fk_ shape.
      if ((gcp.SERVICE_KEY_SECRETS as string[]).includes(s)) assert.match(v, /^fk_[A-Za-z0-9_-]{43}$/, `${s} got an fk_ machine key`);
      else assert.match(v, /^[A-Za-z0-9_-]{43}$/, `${s} got a 32-byte base64url value`);
    }
    assert.match(readFileSync(join(out, 'factory-dev-FACTORY_AS_SIGNING_KEY'), 'utf8'), new RegExp('^-----BEGIN ' + 'PRIVATE KEY-----'), 'the signing key is a private key, not a token');
    assert.equal(createPrivateKey(readFileSync(join(out, 'factory-dev-FACTORY_AS_SIGNING_KEY'), 'utf8')).asymmetricKeyDetails?.namedCurve, 'prime256v1');
    const created = readFileSync(join(out, 'created'), 'utf8').trim().split('\n');
    assert.ok(!created.includes('factory-dev-FACTORY_TOKEN'), 'an existing secret is not re-created, only given its missing version');
  });
  it('an upgrade re-issues a service key made before keys needed the fk_ shape, without reading the old value', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gcp-upgrade-'));
    const bin = join(dir, 'bin'), out = join(dir, 'out');
    mkdirSync(bin); mkdirSync(out);
    // Every secret exists with an enabled version. Only GATEKEEPER_INGRESS_OPERATOR_TOKEN already has the label.
    const gcloud = [
      '#!/bin/sh',
      `OUT=${out}`,
      'echo "$*" >> "$OUT/calls"',
      'case "$*" in',
      '  "auth list"*) echo op@example.test;;',
      '  "secrets describe"*"labels.key-format"*) case "$3" in *OPERATOR_TOKEN) echo fk;; esac;;',
      '  "secrets describe"*|"storage buckets describe"*) exit 0;;',
      '  "secrets versions list"*) echo versions/1;;',
      '  "secrets versions add"*) cat > "$OUT/$4";;',
      'esac',
      'exit 0',
    ].join('\n');
    writeFileSync(join(bin, 'gcloud'), gcloud); chmodSync(join(bin, 'gcloud'), 0o755);
    for (const b of ['terraform', 'crane']) { writeFileSync(join(bin, b), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, b), 0o755); }
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try { gcp.preflight({ ...base(), gcp: { project_id: 'acme-dev-proj', region: 'us-east1' } }); } finally { process.env.PATH = saved; }
    const v = readFileSync(join(out, 'factory-dev-FACTORY_GATEKEEPER_EGRESS_TOKEN'), 'utf8');
    assert.match(v, /^fk_[A-Za-z0-9_-]{43}$/);
    assert.ok(!existsSync(join(out, 'factory-dev-GATEKEEPER_INGRESS_OPERATOR_TOKEN')), 'a key already in the fk_ shape is left alone');
    assert.ok(!existsSync(join(out, 'factory-dev-FACTORY_TOKEN')), 'other generated secrets are never replaced');
    const calls = readFileSync(join(out, 'calls'), 'utf8');
    assert.match(calls, /secrets update factory-dev-FACTORY_GATEKEEPER_EGRESS_TOKEN .*--update-labels=key-format=fk/);
    assert.doesNotMatch(calls, /versions access|--data-file=\S+ .*access/, 'no secret value is read');
  });
  it('mirrors only what is not in the registry yet, and finds gcloud\'s credential helper beside gcloud', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gcp-mirror-'));
    const bin = join(dir, 'bin'), sdk = join(dir, 'sdk'), log = join(dir, 'log');
    mkdirSync(bin); mkdirSync(sdk);
    const exe = (path: string, body: string) => { writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); };
    const have = `sha256:${'1'.repeat(64)}`, missing = `sha256:${'2'.repeat(64)}`;
    exe(join(sdk, 'gcloud'), `case "$*" in *"images describe"*"@${have}"*) echo "${have}";; *"images describe"*) exit 1;; esac`);
    exe(join(sdk, 'docker-credential-gcloud'), 'exit 0');
    symlinkSync(join(sdk, 'gcloud'), join(bin, 'gcloud'));
    exe(join(bin, 'crane'), `command -v docker-credential-gcloud >/dev/null || exit 9; echo "$*" >> ${log}`);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    try {
      gcp.mirrorImages({ ...base(), release: { version: 'v1', images: { control_plane: `r.example/cp@${have}`, console: `r.example/console@${missing}` } } });
    } finally { process.env.PATH = saved; }
    const copies = readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(copies.length, 1);
    assert.match(copies[0], /^copy r\.example\/console@/);
  });
  it('recreates the Cloud Run service agent only when the project has no live one', () => {
    const run = (member: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'gcp-agent-'));
      const log = join(dir, 'log');
      writeFileSync(join(dir, 'policy.json'), JSON.stringify({ bindings: [{ role: 'roles/run.serviceAgent', members: [member] }] }));
      writeFileSync(join(dir, 'gcloud'), `#!/bin/sh\ncase "$*" in *get-iam-policy*) cat ${dir}/policy.json;; *"identity create"*) echo "$*" >> ${log};; esac\n`);
      chmodSync(join(dir, 'gcloud'), 0o755);
      const saved = process.env.PATH;
      process.env.PATH = `${dir}:${saved}`;
      try { gcp.ensureCloudRunServiceAgent('acme-dev-proj'); } finally { process.env.PATH = saved; }
      return existsSync(log);
    };
    const agent = 'service-123@serverless-robot-prod.iam.gserviceaccount.com';
    assert.equal(run(`serviceAccount:${agent}`), false);
    assert.equal(run(`deleted:serviceAccount:${agent}?uid=1`), true);
  });
  it('restarts the egress VM only when a service key is newer than its last start', () => {
    const run = (vmStart: string, keyCreated: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'gcp-roll-'));
      const bin = join(dir, 'bin'), out = join(dir, 'out');
      mkdirSync(bin); mkdirSync(out);
      const gcloud = [
        '#!/bin/sh',
        `OUT=${out}`,
        'case "$*" in',
        `  "compute instances list"*) echo "factory-dev-gatekeeper-egress us-east1-b ${vmStart}";;`,
        `  "secrets versions list"*"tz=UTC"*) echo "${keyCreated}";;`,
        '  "secrets versions list"*) echo "2099-01-01T00:00:00";;', // a zone-less time would read as local: the test fails if the UTC format is not asked for
        '  "compute instances stop"*) echo "$*" >> "$OUT/reset";;',
        '  "compute instances start"*) echo "$*" >> "$OUT/reset";;',
        'esac',
        'exit 0',
      ].join('\n');
      writeFileSync(join(bin, 'gcloud'), gcloud); chmodSync(join(bin, 'gcloud'), 0o755);
      const saved = process.env.PATH;
      process.env.PATH = `${bin}:${saved}`;
      let r: unknown;
      try { r = gcp.rollEgressIfStale({ ...base(), gcp: { project_id: 'acme-dev-proj', region: 'us-east1' } }); } finally { process.env.PATH = saved; }
      return { r, reset: existsSync(join(out, 'reset')) ? readFileSync(join(out, 'reset'), 'utf8') : '' };
    };
    const stale = run('2026-12-11T10:00:00.000-07:00', '2026-12-11T18:00:00Z');
    assert.equal(stale.r, 'factory-dev-gatekeeper-egress');
    assert.match(stale.reset, /instances stop .*--zone=us-east1-b[\s\S]*instances start .*--zone=us-east1-b/);
    const fresh = run('2026-12-11T12:00:00.000-07:00', '2026-12-11T18:00:00Z');
    assert.equal(fresh.r, undefined);
    assert.equal(fresh.reset, '');
  });
  it('the control plane seeds the gatekeepers\' keys from the very secrets they present (no 401 from a missing key)', () => {
    const tf = readFileSync(new URL('../../../landing-zones/gcp/cloud_run.tf', import.meta.url), 'utf8');
    const egressTf = readFileSync(new URL('../../../landing-zones/gcp/egress.tf', import.meta.url), 'utf8');
    const cp = tf.slice(tf.indexOf('resource "google_cloud_run_v2_service" "control_plane"'), tf.indexOf('resource "google_cloud_run_v2_service" "gatekeeper_ingress"'));
    const ing = tf.slice(tf.indexOf('resource "google_cloud_run_v2_service" "gatekeeper_ingress"'));
    const secretOf = (block: string, env: string) => new RegExp(`name = "${env}"\\s+value_source \\{\\s+secret_key_ref \\{\\s+secret\\s+= "\\$\\{local\\.secrets_prefix\\}([A-Z_]+)"`).exec(block)?.[1];
    // Every key the control plane can seed (service-key-seed.ts) is wired to a secret.
    const seedEnvs = [...readFileSync(new URL('../../control-plane/src/service-key-seed.ts', import.meta.url), 'utf8').matchAll(/env: '(FACTORY_SEED_KEY_[A-Z_]+)'/g)].map((m) => m[1]);
    assert.deepEqual(seedEnvs.sort(), ['FACTORY_SEED_KEY_GATEKEEPER_EGRESS', 'FACTORY_SEED_KEY_GATEKEEPER_INGRESS']);
    // Egress: the VM presents FACTORY_GATEKEEPER_EGRESS_TOKEN (egress.tf reads that secret at boot).
    assert.equal(secretOf(cp, 'FACTORY_SEED_KEY_GATEKEEPER_EGRESS'), 'FACTORY_GATEKEEPER_EGRESS_TOKEN');
    assert.match(egressTf, /for s in FACTORY_GATEKEEPER_EGRESS_TOKEN[ ;]/);
    // Ingress: it presents FACTORY_TOKEN, mounted from GATEKEEPER_INGRESS_OPERATOR_TOKEN.
    assert.equal(secretOf(ing, 'FACTORY_TOKEN'), 'GATEKEEPER_INGRESS_OPERATOR_TOKEN');
    assert.equal(secretOf(cp, 'FACTORY_SEED_KEY_GATEKEEPER_INGRESS'), 'GATEKEEPER_INGRESS_OPERATOR_TOKEN');
    // Both secrets are the ones the installer issues in the fk_ shape.
    assert.deepEqual([...(gcp.SERVICE_KEY_SECRETS as string[])].sort(), ['FACTORY_GATEKEEPER_EGRESS_TOKEN', 'GATEKEEPER_INGRESS_OPERATOR_TOKEN']);
  });
  it('gatekeeper-ingress can read the secrets it mounts, and the cert host list does not follow the console image', () => {
    const run = readFileSync(new URL('../../../landing-zones/gcp/cloud_run.tf', import.meta.url), 'utf8');
    const iam = readFileSync(new URL('../../../landing-zones/gcp/iam.tf', import.meta.url), 'utf8');
    const svc = run.slice(run.indexOf('resource "google_cloud_run_v2_service" "gatekeeper_ingress"'));
    const block = svc.slice(0, svc.indexOf('\n}\n'));
    const mounted = [...block.matchAll(/secret\s*=\s*"\$\{local\.secrets_prefix\}([A-Z_]+)"/g)].map((m) => m[1]);
    assert.ok(mounted.length >= 2);
    const grant = iam.slice(iam.indexOf('"dm_runtime_secrets"'));
    for (const s of mounted) assert.match(grant.slice(0, grant.indexOf('\n}\n')), new RegExp(`"${s}"`), `gatekeeper-ingress SA must be granted ${s}`);
    // The cert host list must not follow the console image (adding or dropping the image would replace an in-use cert).
    const lb = readFileSync(new URL('../../../landing-zones/gcp/lb.tf', import.meta.url), 'utf8');
    const certHosts = /cert_hosts\s*=\s*(.*)/.exec(lb)?.[1] ?? '';
    assert.doesNotMatch(certHosts, /console_enabled|console_image/);
    assert.doesNotMatch(/console_host\s*=\s*(.*)/.exec(lb)?.[1] ?? '', /console_image/);
  });
  it('a Cloud Run service with always-allocated CPU asks for at least 1 vCPU (the API rejects less)', () => {
    const tf = readFileSync(new URL('../../../landing-zones/gcp/cloud_run.tf', import.meta.url), 'utf8');
    const vars = readFileSync(new URL('../../../landing-zones/gcp/variables.tf', import.meta.url), 'utf8');
    for (const m of tf.matchAll(/resources \{([^{}]*)limits = \{([^}]*)\}/g)) {
      if (!/cpu_idle\s*=\s*false/.test(m[1])) continue;
      const variable = /cpu\s*=\s*var\.(\w+)/.exec(m[2])?.[1];
      const cpu = variable ? new RegExp(`variable "${variable}" \\{[^}]*default\\s*=\\s*"([0-9.]+)(m?)"`).exec(vars) : /cpu\s*=\s*"([0-9.]+)(m?)"/.exec(m[2]);
      assert.ok(cpu, 'always-allocated service sets a cpu limit, or a variable with a default');
      const v = cpu[2] === 'm' ? Number(cpu[1]) / 1000 : Number(cpu[1]);
      assert.ok(v >= 1, `always-allocated cpu ${cpu[0]} must be >= 1`);
    }
    assert.match(tf, /resource "google_cloud_run_v2_service" "gatekeeper_ingress"[\s\S]*?cpu_idle = false/);
  });
  it('Cloud Run services never set reserved env names, and the egress VM zone is not hard-coded to -a', () => {
    const tf = readFileSync(new URL('../../../landing-zones/gcp/cloud_run.tf', import.meta.url), 'utf8');
    for (const reserved of ['PORT', 'K_SERVICE', 'K_REVISION', 'K_CONFIGURATION']) {
      assert.doesNotMatch(tf, new RegExp(`name\\s*=\\s*"${reserved}"`), `${reserved} is reserved on Cloud Run (the API rejects it)`);
    }
    const vars = readFileSync(new URL('../../../landing-zones/gcp/variables.tf', import.meta.url), 'utf8');
    assert.match(vars, /variable "zone_suffix" \{[^}]*default\s*=\s*""/s);
    assert.equal(gcp.toTfvars(base()).zone_suffix, '');
  });
  it('the console is told the control plane URL it reads (FACTORY_CONTROL_PLANE_URL) and can reach it over the VPC', () => {
    const tf = readFileSync(new URL('../../../landing-zones/gcp/cloud_run.tf', import.meta.url), 'utf8');
    const svc = tf.slice(tf.indexOf('resource "google_cloud_run_v2_service" "console"'));
    const block = svc.slice(0, svc.indexOf('\n}\n'));
    assert.match(block, /name\s*=\s*"FACTORY_CONTROL_PLANE_URL"\s*\n\s*value\s*=\s*local\.control_plane_url/);
    // The control plane 404s a Host it was not told about, so the host in that URL must be allowed.
    assert.match(tf, /FACTORY_ALLOWED_HOSTS"\s*\n\s*value\s*=\s*join\(",", compact\(concat\(local\.lb_hosts, \[local\.control_plane_host, local\.perimeter_on \? local\.agent_control_plane_host : ""\]\)\)\)/);
    assert.doesNotMatch(tf.slice(0, tf.indexOf('output "control_plane_url"')), /value\s*=\s*(local\.images_ready \? )?google_cloud_run_v2_service\.control_plane\[0\]\.uri/, 'in-VPC callers use the allowed deterministic URL');
    assert.match(block, /vpc_access\s*\{/, 'the control plane is internal-and-LB only; the console reaches it through the VPC');
    const src = readFileSync(new URL('../../../packages/console/server.ts', import.meta.url), 'utf8');
    assert.match(src, /process\.env\.FACTORY_CONTROL_PLANE_URL/);
  });
  it('the control plane is told where people sign in and where the console is (mirrors AWS login base and allowed origins)', () => {
    const tf = readFileSync(new URL('../../../landing-zones/gcp/cloud_run.tf', import.meta.url), 'utf8');
    const cp = tf.slice(tf.indexOf('resource "google_cloud_run_v2_service" "control_plane"'), tf.indexOf('resource "google_cloud_run_v2_service" "console"'));
    for (const [name, value] of [['FACTORY_LOGIN_BASE_URL', 'local\\.login_base_url'], ['FACTORY_CONSOLE_BASE_URL', 'local\\.console_origin']]) {
      assert.match(cp, new RegExp(`name\\s*=\\s*"${name}"[\\s\\S]{0,160}?value\\s*=\\s*${value}`), `${name} is passed to the control plane`);
    }
    assert.match(cp, /"FACTORY_LOGIN_ALLOWED_ORIGINS"[\s\S]{0,80}?join\(",", local\.login_allowed_origins\)/);
    // The console host must be among the origins a sign-in may finish on, or the cookie lands on the API host.
    assert.match(tf, /login_allowed_origins\s*=.*local\.console_origin/);
    // Every origin the control plane is given is computed from variables; a literal https origin must not appear in those locals.
    assert.doesNotMatch(tf.slice(tf.indexOf('login_base_url ='), tf.indexOf('login_base_url =') + 600).replace(/"https:\/\/\$\{/g, ''), /"https:\/\/[a-z]/, 'no literal host');
  });
  it('auth state (setup, identity providers, people, grants, keys, sessions) is durable, not on the /tmp ledger directory', () => {
    const tf = readFileSync(new URL('../../../landing-zones/gcp/cloud_run.tf', import.meta.url), 'utf8');
    const cp = tf.slice(tf.indexOf('resource "google_cloud_run_v2_service" "control_plane"'), tf.indexOf('resource "google_cloud_run_v2_service" "console"'));
    for (const name of ['FACTORY_PRINCIPALS_STORE_URI', 'FACTORY_GRANTS_STORE_URI', 'FACTORY_KEYS_STORE_URI', 'FACTORY_SPEAK_AS_STORE_URI', 'FACTORY_IDP_CONFIG_STORE_URI', 'FACTORY_SETUP_STORE_URI', 'FACTORY_MCP_OAUTH_STORE_URI', 'FACTORY_SESSIONS_STORE_URI', 'FACTORY_REVOCATION_STORE_URI', 'FACTORY_RECOVERY_OUTBOX_URI']) {
      assert.match(cp, new RegExp(`name\\s*=\\s*"${name}"[\\s\\S]{0,80}?value\\s*=\\s*"gcs://\\$\\{google_storage_bucket\\.state\\.name\\}/auth/`), `${name} points at the versioned state bucket`);
    }
  });
});
