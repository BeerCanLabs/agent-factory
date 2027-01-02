// DESIGN_AUTHORITY.md §6.3 E6 and S1, §6.12 A1, §6.13 R1: the Google Cloud and Compose landing zones (GAP-490 to GAP-495).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadAsKeySetFromEnv } from '@beercanlabs/factory-auth';
import { files, read, repoRoot } from './support.js';

const GCP = 'landing-zones/gcp';
const PREFIX = 'factory-prod-';
const tf = files(GCP, (f) => f.endsWith('.tf') && !f.includes('/bootstrap/')).map((f) => read(f)).join('\n');

/** A top-level Terraform resource, or '' when there is none. */
const resource = (type: string, name: string) => tf.match(new RegExp(`^resource "${type}" "${name}" \\{[\\s\\S]*?\\n\\}`, 'm'))?.[0] ?? '';
const resources = (type: string) => [...tf.matchAll(new RegExp(`^resource "${type}" "(\\w+)" \\{[\\s\\S]*?\\n\\}`, 'gm'))].map((m) => ({ name: m[1], text: m[0] }));
const variable = (name: string) => tf.match(new RegExp(`^variable "${name}" \\{[\\s\\S]*?\\n\\}`, 'm'))?.[0] ?? '';
const roleOf = (b: string) => b.match(/\brole\s*=\s*(\S+)/)?.[1].replace(/"/g, '') ?? '';

/** Evaluates an IAM condition on a resource name. The functions used here mean the same in CEL and in this translation. */
function allows(binding: string, name: string, type: string): boolean {
  const raw = binding.match(/expression\s*=\s*"((?:[^"\\]|\\.)*)"/)?.[1];
  assert.ok(raw, 'the binding has a condition');
  assert.ok((raw.match(/&&|\|\||!(?!=)/g) ?? []).length <= 12, 'Google Cloud allows at most 12 logical operators in a condition');
  const extract = (s: string, template: string) => {
    const [before, after] = template.split(/\{\w+\}/);
    const at = s.indexOf(before);
    if (at < 0) return '';
    const rest = s.slice(at + before.length);
    if (!after) return rest;
    const end = rest.indexOf(after);
    return end < 0 ? '' : rest.slice(0, end);
  };
  const js = raw
    .replaceAll('${local.secrets_prefix}', PREFIX)
    .replace(/resource\.name\.extract\(('[^']*')\)/g, 'extract(name, $1)')
    .replace(/resource\.name/g, 'name')
    .replace(/resource\.type/g, 'type');
  return Boolean(new Function('name', 'type', 'extract', `return (${js});`)(name, type, extract));
}
const secret = (id: string) => [`projects/123/secrets/${id}`, 'secretmanager.googleapis.com/Secret'] as const;
const version = (id: string) => [`projects/123/secrets/${id}/versions/7`, 'secretmanager.googleapis.com/SecretVersion'] as const;

describe('S1 the Google Cloud builder reads only skill packages (GAP-490)', () => {
  const isBuilder = (b: { text: string }) => /member\s*=.*google_service_account\.(cloudbuild|cb_source|cb_sandbox|skill_checker)\./.test(b.text);
  it('no build account has a project-level storage role', () => {
    for (const b of resources('google_project_iam_member').filter(isBuilder)) assert.doesNotMatch(roleOf(b.text), /storage/, b.name);
  });
  it('the builder and the skill checker may only read skill packages, and reach no bucket that holds factory or agent data', () => {
    const folder = resource('google_storage_managed_folder', 'skill_packages');
    assert.match(folder, /bucket\s*=\s*google_storage_bucket\.config\.name/);
    const packages = resources('google_storage_managed_folder_iam_member').filter(isBuilder);
    assert.deepEqual(packages.map((g) => g.text.match(/google_service_account\.(\w+)/)?.[1]).sort(), ['cb_source', 'skill_checker']);
    for (const g of packages) {
      assert.equal(roleOf(g.text), 'roles/storage.objectViewer');
      assert.match(g.text, /managed_folder\s*=\s*google_storage_managed_folder\.skill_packages\.name/);
    }
    for (const g of resources('google_storage_bucket_iam_member').filter(isBuilder)) assert.doesNotMatch(g.text, /google_storage_bucket\.(mind|ledger_worm|state|config|addons)\b/, g.name);
    // The folder the control plane writes packages to is the one the builders may read.
    const name = folder.match(/name\s*=\s*"([^"]+)\/"/)?.[1];
    assert.deepEqual([...tf.matchAll(/name\s*=\s*"FACTORY_SKILL_PACKAGES_URI"\s*value\s*=\s*"([^"]+)"/g)].map((m) => m[1]), [`gcs://\${google_storage_bucket.config.name}/${name}`]);
  });
});

describe('R1 Google Cloud state is durable (GAP-491)', () => {
  const cp = resource('google_cloud_run_v2_service', 'control_plane');
  it('every state path the control plane is given is on /data; only the working ledger and caches are temporary', () => {
    const temporary = [...cp.matchAll(/name\s*=\s*"(\w+)"\s*value\s*=\s*"\/tmp\//g)].map((m) => m[1]).sort();
    assert.deepEqual(temporary, ['FACTORY_LEDGER_PATH', 'MEMORY_EPHEMERAL_DIR', 'MEMORY_STORE_DIR']);
    assert.match(cp, /name\s*=\s*"FACTORY_DATA_DIR"\s*value\s*=\s*"\/data"/);
    for (const name of ['FACTORY_GROUPS_DIR', 'FACTORY_TEAMS_DIR', 'FACTORY_ADDONS_DIR']) assert.match(cp, new RegExp(`name\\s*=\\s*"${name}"\\s*value\\s*=\\s*"/data/`), name);
  });
  it('checkpoints ship every 10 seconds', () => {
    assert.match(cp, /name\s*=\s*"FACTORY_LEDGER_CHECKPOINT_SECONDS"\s*value\s*=\s*"10"/);
  });
  it('LG1: nothing restarts an instance that has handed over and stands still', () => {
    assert.doesNotMatch(cp, /liveness_probe/);
  });
  it('LG1: the ledger lease is in the state bucket, where a new instance and the old one both see it, and its old versions are removed', () => {
    assert.match(cp, /name\s*=\s*"FACTORY_LEDGER_LEASE_URI"\s*value\s*=\s*"gcs:\/\/\$\{google_storage_bucket\.state\.name\}\/lease\//);
    const rule = resource('google_storage_bucket', 'state').match(/lifecycle_rule \{[\s\S]*?\n  \}/)?.[0] ?? '';
    assert.match(rule, /matches_prefix\s*=\s*\["lease\/"\]/);
    assert.match(rule, /days_since_noncurrent_time\s*=\s*1/);
  });
  it('the permanent retention lock is a choice and is off by default', () => {
    assert.match(variable('lock_ledger_retention'), /default\s*=\s*false/);
    assert.match(resource('google_storage_bucket', 'ledger_worm'), /is_locked\s*=\s*var\.lock_ledger_retention/);
  });
});

describe('S1 the Google Cloud control plane holds only the rights it uses (GAP-492)', () => {
  const cpProject = resources('google_project_iam_member').filter((b) => /member\s*=.*google_service_account\.control_plane\./.test(b.text));
  it('in the factory project it cannot administer service accounts, act as any account, or change service access', () => {
    const inFactory = cpProject.filter((b) => /project\s*=\s*var\.project_id/.test(b.text));
    assert.ok(inFactory.length > 0);
    for (const b of inFactory) assert.doesNotMatch(roleOf(b.text), /iam\.serviceAccount|run\.admin|secretmanager\.admin|roles\/(owner|editor)/, b.name);
  });
  it('it acts only as the agent, builder and skill-checker accounts', () => {
    const users = resources('google_service_account_iam_member').filter((b) => /serviceAccountUser/.test(b.text) && /control_plane\./.test(b.text));
    assert.deepEqual(users.map((b) => b.text.match(/service_account_id\s*=\s*google_service_account\.(\w+)/)?.[1]).sort(), ['agent', 'cb_sandbox', 'cb_source', 'cloudbuild', 'skill_checker']);
    const identity = cpProject.filter((b) => /serviceAccount/.test(roleOf(b.text)));
    assert.equal(identity.length, 2);
    for (const b of identity) assert.match(b.text, /project\s*=\s*var\.agent_identity_project_id/, b.name);
  });
  it('it writes provider keys but never reads them or grants access to them', () => {
    const write = resource('google_project_iam_member', 'cp_secret_write');
    const readIt = resource('google_project_iam_member', 'cp_secret_read');
    const grant = resource('google_project_iam_member', 'cp_secret_grant');
    for (const id of ['OPENAI_API_KEY', 'JIRA_API_TOKEN', 'ada_GITHUB_TOKEN', 'ada_DISCORD_BOT_TOKEN']) {
      assert.ok(allows(write, ...secret(PREFIX + id)), `writes ${id}`);
      assert.ok(!allows(readIt, ...version(PREFIX + id)) && !allows(readIt, ...secret(PREFIX + id)), `does not read ${id}`);
      assert.ok(!allows(grant, ...secret(PREFIX + id)), `does not grant ${id}`);
    }
    assert.ok(allows(readIt, ...version(`${PREFIX}ada_WEBHOOK_SECRET`)) && allows(grant, ...secret(`${PREFIX}ada_WEBHOOK_SECRET`)), 'an agent secret still works');
    for (const b of [write, readIt, grant]) {
      for (const id of ['other-team-secret', `${PREFIX}SETUP_CODE`, `${PREFIX}SETUP_CODE_DIGEST`]) assert.ok(!allows(b, ...secret(id)) && !allows(b, ...version(id)), id);
    }
    for (const id of ['FACTORY_TOKEN', 'GATEKEEPER_INGRESS_TOKEN']) assert.ok(!allows(grant, ...secret(PREFIX + id)), `does not grant ${id}`);
  });
  it('S1 it checks webhook signing secrets itself and gives no agent access to one (GAP-555)', () => {
    const id = `${PREFIX}WEBHOOK_SIGNING_NOVA_CI_HOOK_0123456789ABCDEF`;
    assert.ok(allows(resource('google_project_iam_member', 'cp_secret_write'), ...secret(id)), 'writes it');
    assert.ok(allows(resource('google_project_iam_member', 'cp_secret_read'), ...version(id)), 'reads it');
    assert.ok(!allows(resource('google_project_iam_member', 'cp_secret_grant'), ...secret(id)), 'does not grant it');
  });
  it('only the read role can read a value, and only the grant role can change access', () => {
    const perms = (name: string) => resource('google_project_iam_custom_role', name).match(/permissions\s*=\s*\[([\s\S]*?)\]/)?.[1] ?? '';
    for (const role of ['secret_create', 'secret_write', 'secret_grant', 'secret_delete']) {
      assert.ok(perms(role), role);
      assert.doesNotMatch(perms(role), /versions\.access/, role);
    }
    assert.doesNotMatch(perms('secret_create') + perms('secret_write') + perms('secret_delete'), /setIamPolicy/);
    assert.match(perms('secret_delete'), /secretmanager\.secrets\.delete/);
    assert.doesNotMatch(perms('secret_delete'), /versions\.access|secrets\.get[^I]/);
  });
  it('the control plane may delete a provider API key and no other secret', () => {
    const del = resource('google_project_iam_member', 'cp_secret_delete');
    assert.ok(allows(del, ...secret(`${PREFIX}OPENAI_API_KEY`)), 'deletes a provider key');
    assert.ok(allows(del, ...secret(`${PREFIX}GEMINI_API_KEY`)), 'deletes a provider key');
    for (const id of ['FACTORY_TOKEN', 'ada_GITHUB_TOKEN', 'ada_DISCORD_BOT_TOKEN', 'SETUP_CODE', 'other-team-secret']) {
      assert.ok(!allows(del, ...secret(id.startsWith('other') ? id : PREFIX + id)), id);
    }
  });
  it('the gatekeeper-egress conditions match the version of a key it reads', () => {
    const keys = resource('google_project_iam_member', 'gw_provider_api_keys');
    const bots = resource('google_project_iam_member', 'gw_discord_bot_tokens');
    for (const id of ['OPENAI_API_KEY', 'JIRA_API_TOKEN', 'ada_GITHUB_TOKEN']) assert.ok(allows(keys, ...version(PREFIX + id)), id);
    for (const id of ['connections---x_API_KEY', 'shared---x_API_TOKEN', 'users---x_GITHUB_TOKEN']) assert.ok(!allows(keys, ...version(PREFIX + id)), id);
    assert.ok(allows(bots, ...version(`${PREFIX}ada_DISCORD_BOT_TOKEN`)));
    // gatekeeper-ingress listens with each agent's own bot token (AWS: aws_iam_role_policy.gatekeeper_ingress), and reads no other of these secrets.
    const listener = resource('google_project_iam_member', 'dm_discord_bot_tokens');
    assert.match(listener, /google_service_account\.gatekeeper_ingress\.email/);
    assert.match(listener, /roles\/secretmanager\.secretAccessor/);
    assert.ok(allows(listener, ...version(`${PREFIX}ada_DISCORD_BOT_TOKEN`)));
    for (const id of ['OPENAI_API_KEY', 'ada_GITHUB_TOKEN', 'FACTORY_TOKEN', 'FACTORY_AS_SIGNING_KEY']) assert.ok(!allows(listener, ...version(PREFIX + id)), `gatekeeper-ingress does not read ${id}`);
    assert.ok(!allows(listener, ...version('other-ada_DISCORD_BOT_TOKEN')), 'only this factory’s');
    for (const b of [keys, bots]) for (const id of ['FACTORY_TOKEN', 'ada_WEBHOOK_SECRET']) assert.ok(!allows(b, ...version(PREFIX + id)), id);
  });
});

describe('S1 the sign-in and run signing key is permanent and only the control plane holds it (GAP-321)', () => {
  it('Google Cloud: the control plane reads it by name, and no other service is given it', () => {
    assert.match(resource('google_cloud_run_v2_service', 'control_plane'), /name\s*=\s*"FACTORY_AS_SIGNING_KEY_SECRET"\s*value\s*=\s*"FACTORY_AS_SIGNING_KEY"/);
    for (const other of [read('landing-zones/gcp/egress.tf'), resource('google_cloud_run_v2_service', 'gatekeeper_ingress'), resource('google_cloud_run_v2_service', 'console'), resource('google_secret_manager_secret_iam_member', 'gw_runtime_secrets')]) {
      assert.ok(other);
      assert.doesNotMatch(other, /AS_SIGNING_KEY/);
    }
  });
  it('Compose: the token script makes a key the control plane accepts, and only the control plane is given it', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'compose-tokens-')), 'env');
    const generate = () => execFileSync('bash', [join(repoRoot, 'landing-zones/compose/generate-tokens.sh'), file], { encoding: 'utf8' });
    const out = generate();
    const first = readFileSync(file, 'utf8');
    const material = first.match(/^FACTORY_LOCAL_AS_SIGNING_KEY='(.*)'$/m)?.[1] ?? '';
    const { ephemeral } = await loadAsKeySetFromEnv({ FACTORY_AS_SIGNING_KEY: material });
    assert.equal(ephemeral, false);
    assert.ok(!out.includes(JSON.parse(material).d), 'the key is never printed');
    generate();
    assert.equal(readFileSync(file, 'utf8'), first, 'a second run changes nothing');
    const compose = read('landing-zones/compose/docker-compose.yml');
    assert.equal(compose.match(/FACTORY_LOCAL_AS_SIGNING_KEY/g)?.length, 1);
    assert.match(compose.slice(compose.indexOf('\n  control-plane:'), compose.indexOf('\n  gatekeeper-egress:')), /FACTORY_AS_SIGNING_KEY: \$\{FACTORY_LOCAL_AS_SIGNING_KEY:\?/);
  });
});

describe('S1 run tokens are made by the control plane alone (GAP-321, GAP-524)', () => {
  it('both services use the public-key kind, and the shared key is nowhere in either landing zone', () => {
    const zones = ['landing-zones/gcp', 'landing-zones/compose'].flatMap((d) => files(d, (f) => /\.(tf|ya?ml|sh|mjs|env)$/.test(f)));
    for (const f of zones) assert.doesNotMatch(read(f), /RUN_TOKEN_KEY/, f);
    assert.match(resource('google_cloud_run_v2_service', 'control_plane'), /name\s*=\s*"FACTORY_RUN_TOKEN_ALG"\s*value\s*=\s*"ES256"/);
    assert.match(read('landing-zones/gcp/egress.tf'), /-e FACTORY_RUN_TOKEN_ALG=ES256/);
    const compose = read('landing-zones/compose/docker-compose.yml');
    assert.match(compose, /^x-factory-keys: &factory-keys\n(?:  .*\n)*?  FACTORY_RUN_TOKEN_ALG: ES256$/m);
    for (const s of ['control-plane', 'gatekeeper-egress']) assert.match(compose.slice(compose.indexOf(`\n  ${s}:`)).split(/\n  \w[\w-]*:\n/)[1], /<<: \*factory-keys/, s);
  });
});

describe('AS4 a Google Cloud add-on is alone with its data and has no way out (GAP-497)', () => {
  const tagsOf = (name: string) => resource('google_compute_firewall', name).match(/target_tags\s*=\s*\[([^\]]*)\]/)?.[1] ?? '';
  it('its firewall tag is refused everything but the Google range that carries the factory API', () => {
    for (const rule of ['agents_deny_all_egress', 'agents_allow_google_apis', 'agents_allow_control_plane']) assert.match(tagsOf(rule), /"factory-addon"/, rule);
    assert.doesNotMatch(tagsOf('agents_allow_gatekeeper'), /factory-addon/, 'no egress until an admin can grant it (TSK-515)');
  });
  it('AS6: the gatekeeper-egress calls add-ons at the address they run at, as itself, and gets no right to start a job', () => {
    const template = resource('google_cloud_run_v2_service', 'console').match(/"(https:\/\/\$\{local\.name\}-addon-\{name\}[^"]*)"/)?.[1];
    assert.ok(template);
    const egress = read('landing-zones/gcp/egress.tf');
    assert.ok(egress.includes(`-e FACTORY_GATEKEEPER_ADDON_UPSTREAM=${template} -e FACTORY_GATEKEEPER_ADDON_IDENTITY=google`));
    assert.match(resource('google_project_iam_custom_role', 'service_call'), /permissions\s*=\s*\["run\.routes\.invoke"\]/);
    assert.match(resource('google_project_iam_member', 'gw_service_call'), /custom_role\.service_call\.id[\s\S]*google_service_account\.gatekeeper_egress\.email/);
    for (const g of resources('google_project_iam_member')) if (/google_service_account\.gatekeeper_egress\.email/.test(g.text)) assert.doesNotMatch(g.text, /roles\/run\./);
  });
  it('no account is shared by add-ons, and none is opened to every caller', () => {
    assert.doesNotMatch(tf, /google_service_account" "addon"|FACTORY_ADDON_SA|FACTORY_ADDON_INVOKERS/);
    const grants = resources('google_storage_bucket_iam_member').filter((g) => /google_storage_bucket\.addons\b/.test(g.text));
    assert.deepEqual(grants.map((g) => g.text.match(/google_service_account\.(\w+)/)?.[1]), ['control_plane']);
    assert.match(resource('google_cloud_run_v2_service', 'console'), /name\s*=\s*"FACTORY_CONSOLE_ADDON_IDENTITY"\s*value\s*=\s*"google"/);
  });
});

describe('E1 the egress machine accepts its callers (GAP-498)', () => {
  it('its own firewall, which refuses by default, is opened for the factory network on the gatekeeper port before anything else', () => {
    const vm = read('landing-zones/gcp/egress.tf');
    const rules = vm.split('\n').filter((line) => /^\s*iptables /.test(line)).map((line) => line.trim());
    // One line for each network mode: look for the rule, and add it only when it is missing, so a restart adds no second one.
    const rule = (nic: string) => `INPUT ${nic}-p tcp --dport 8081 -s \${var.vpc_supernet} -j ACCEPT`;
    assert.deepEqual(rules, ['-i eth1 ', ''].map((nic) => `iptables -w -C ${rule(nic)} 2>/dev/null || iptables -w -I ${rule(nic)}`));
    assert.ok(vm.lastIndexOf('iptables -w -I') < vm.indexOf('TOKEN=$(curl'));
    assert.doesNotMatch(vm, /iptables[^\n]*(0\.0\.0\.0\/0|-P INPUT ACCEPT|-F)/);
  });
});

describe('E3 the gatekeeper-egress is given time to write its last rows (GAP-472)', () => {
  it('both landing zones stop the container at least 10 seconds after the drain ends', () => {
    const vm = read('landing-zones/gcp/egress.tf');
    const compose = read('landing-zones/compose/docker-compose.yml');
    const egress = compose.slice(compose.indexOf('\n  gatekeeper-egress:'), compose.indexOf('\n  gatekeeper-ingress:'));
    for (const [text, stop] of [[vm, /--stop-timeout (\d+)/], [vm, /TimeoutStopSec=(\d+)/], [egress, /stop_grace_period: (\d+)s/]] as const) {
      const grace = Number(text.match(/FACTORY_SHUTDOWN_GRACE_MS[=:] ?(\d+)/)?.[1]);
      assert.ok(grace > 0 && Number(text.match(stop)?.[1]) * 1000 >= grace + 10_000, String(stop));
    }
  });
});

describe('E11 every landing zone refuses undeclared actions unless told not to (GAP-070)', () => {
  it('the setting is on by default and reaches the gatekeeper-egress', () => {
    for (const zone of ['aws', 'gcp']) {
      const variable = read(`landing-zones/${zone}/variables.tf`).match(/variable "enforce_declared_actions" \{[\s\S]*?\n\}/)?.[0] ?? '';
      assert.match(variable, /type\s*=\s*bool\n\s*default\s*=\s*true/, zone);
    }
    assert.match(read('landing-zones/aws/ecs.tf'), /name = "FACTORY_ENFORCE_DECLARED_ACTIONS", value = tostring\(var\.enforce_declared_actions\)/);
    assert.match(read('landing-zones/gcp/egress.tf'), /-e FACTORY_ENFORCE_DECLARED_ACTIONS=\$\{var\.enforce_declared_actions\} /);
    const compose = read('landing-zones/compose/docker-compose.yml');
    assert.match(compose.slice(compose.indexOf('\n  gatekeeper-egress:'), compose.indexOf('\n  gatekeeper-ingress:')), /FACTORY_ENFORCE_DECLARED_ACTIONS: \$\{FACTORY_LOCAL_ENFORCE_DECLARED_ACTIONS:-true\}/);
  });
});

describe('A2 the control plane counts the proxies in front of it (GAP-523)', () => {
  it('Google Cloud: the load balancer adds two addresses, and Cloudflare in front adds one more', () => {
    assert.match(resource('google_cloud_run_v2_service', 'control_plane'), /name\s*=\s*"FACTORY_TRUSTED_PROXY_COUNT"\s*value\s*=\s*var\.ingress_mode == "cloudflare" \? "3" : "2"/);
  });
  it('Compose: nothing is in front unless the operator says so', () => {
    assert.match(read('landing-zones/compose/docker-compose.yml'), /FACTORY_TRUSTED_PROXY_COUNT: \$\{FACTORY_LOCAL_TRUSTED_PROXY_COUNT:-0\}/);
  });
});

describe('E6 Google Cloud agents reach only this factory (GAP-493)', () => {
  it('with a perimeter, agents get the restricted range and lose the general one', () => {
    assert.match(resource('google_compute_firewall', 'agents_allow_google_apis'), /destination_ranges\s*=\s*\[local\.agent_api_range\]/);
    assert.match(tf, /agent_api_range\s*=\s*local\.perimeter_on \? "199\.36\.153\.4\/30" : "199\.36\.153\.8\/30"/);
  });
  it('every agent is given the address agents use for the control plane, static or created at run time', () => {
    assert.match(resource('google_cloud_run_v2_job', 'agents'), /name\s*=\s*"FACTORY_URL"\s*value\s*=\s*local\.images_ready \? local\.agent_control_plane_url/);
    assert.match(resource('google_cloud_run_v2_service', 'control_plane'), /name\s*=\s*"FACTORY_PUBLIC_URL"\s*value\s*=\s*local\.agent_control_plane_url/);
  });
});

describe('A1 Compose is limited to the local machine (GAP-495)', () => {
  const compose = read('landing-zones/compose/docker-compose.yml');
  const service = (name: string) => compose.match(new RegExp(`^  ${name}:\\n(?:(?:    .*)?\\n)+`, 'm'))?.[0] ?? '';
  it('every published port is bound to the loopback address', () => {
    const ports = [...compose.matchAll(/^    ports:\n((?:      - .*\n)+)/gm)].flatMap((m) => m[1].trim().split('\n').map((p) => p.trim()));
    assert.ok(ports.length > 0);
    for (const p of ports) assert.match(p, /^- "127\.0\.0\.1:\d+:\d+"$/);
  });
  it('no credential has a built-in value', () => {
    const creds = [...compose.matchAll(/^ +(\w*(?:TOKEN|_KEY)|FACTORY_SEED_KEY_\w+): (.*)$/gm)];
    assert.ok(creds.length >= 6);
    for (const [, name, value] of creds) assert.match(value, /^\$\{\w+:\?[^}]+\}$/, name);
  });
  it('only the control plane shares a network with the container API', () => {
    assert.match(service('docker-proxy'), /^    networks: \[docker-api\]$/m);
    const joined = [...compose.matchAll(/^    networks: \[([^\]]*)\]/gm)].filter((m) => m[1].split(', ').includes('docker-api'));
    assert.equal(joined.length, 2);
    assert.match(service('control-plane'), /^    networks: \[[^\]]*docker-api/m);
    assert.match(compose, /^  docker-api:\n    internal: true/m);
  });
  it('images that are pulled are pinned by digest', () => {
    for (const f of ['docker-compose.yml', 'docker-compose.e2e.yml']) {
      for (const [, image] of read(`landing-zones/compose/${f}`).matchAll(/^    image: (.*)$/gm)) if (!/^factory-/.test(image)) assert.match(image, /@sha256:[0-9a-f]{64}$/, image);
    }
  });
});
