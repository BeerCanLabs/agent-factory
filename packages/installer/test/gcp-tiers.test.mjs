// DESIGN_AUTHORITY.md §6.19, S1, E6, R1: on Google Cloud every tier setting takes effect or is refused, and the installer says
// what the operator must provide.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gcpTierVars } from '../src/tiers.mjs';
import { GCP_ALWAYS, gcpTerraform, loadProvider, toProviderConfig, undeliverableGcpChoices } from '../src/gcp.mjs';

const moduleDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'landing-zones', 'gcp');
const declared = new Set([...readFileSync(join(moduleDir, 'variables.tf'), 'utf8').matchAll(/^variable "([^"]+)"/gm)].map((m) => m[1]));
const provider = await loadProvider(moduleDir);
const rec = (extra = {}) => ({
  schema_version: 1, deployment_id: 'acme-gcp', cloud: 'gcp', environment: 'prod', tier: 'standard',
  gcp: { project_id: 'acme-factory-01', region: 'us-east1' },
  network: { base_domain: 'acme.test', ingress_cidrs: ['192.0.2.0/24'] },
  ...extra,
});
const vars = (r) => provider.toTfvars(toProviderConfig(r));

test('every setting a tier resolves is passed to the module as a declared variable, or is one the module always applies', () => {
  for (const tier of ['standard', 'enterprise']) {
    const settings = gcpTierVars(rec({ tier }));
    const written = vars(rec({ tier }));
    for (const [name, value] of Object.entries(settings)) {
      if (name in GCP_ALWAYS) continue;
      assert.ok(declared.has(name), `${name} is not a variable of the module`);
      assert.deepEqual(written[name], value, `${tier} ${name} does not reach the module`);
    }
  }
});

test('everything the provider writes is a declared variable', () => {
  assert.deepEqual(Object.keys(vars(rec())).filter((k) => !declared.has(k)), []);
});

test('the tiers deploy different things, as advertised', () => {
  const s = vars(rec()), e = vars(rec({ tier: 'enterprise' }));
  assert.deepEqual([s.egress_mode, s.gatekeeper_egress_machine_type, s.ledger_retention_days, s.log_retention_days], ['dual_homed', 'e2-small', 365, 30]);
  assert.deepEqual([e.egress_mode, e.gatekeeper_egress_machine_type, e.ledger_retention_days, e.log_retention_days], ['nat', 'e2-medium', 730, 365]);
});

test('a choice the module cannot deliver is refused with a reason, never dropped', async () => {
  const refused = {
    Starter: { tier: 'starter' },
    'Cloudflare tunnel': { waf_provider: 'cloudflare' },
    'no Cloud Armor': { waf_provider: 'none' },
    'no load balancer': { tier_overrides: { enable_load_balancer: false } },
    'ingress CPU on request': { tier_overrides: { ingress_cpu_idle: true } },
  };
  for (const [name, extra] of Object.entries(refused)) {
    assert.ok(undeliverableGcpChoices(rec(extra)).length > 0, name);
    await assert.rejects(gcpTerraform(rec(extra), moduleDir, { action: 'plan' }), /not available on Google Cloud/, name);
  }
  assert.deepEqual(undeliverableGcpChoices(rec()), []);
  assert.deepEqual(undeliverableGcpChoices(rec({ tier: 'enterprise' })), []);
  const { tier, ...untiered } = rec();
  assert.deepEqual(undeliverableGcpChoices(untiered), [], 'a record with no tier keeps the module defaults');
});

test('agent identities get a project of their own, derived when it is not named', () => {
  assert.equal(vars(rec()).agent_identity_project_id, 'acme-factory-01-agents');
  const long = vars(rec({ gcp: { project_id: 'acme-factory-production-0001x' } })).agent_identity_project_id;
  assert.match(long, /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/);
  assert.equal(vars(rec({ gcp: { project_id: 'acme-factory-01', agent_identity_project_id: 'acme-people' } })).agent_identity_project_id, 'acme-people');
  assert.ok(provider.validate(toProviderConfig(rec({ gcp: { project_id: 'acme-factory-01', agent_identity_project_id: 'acme-factory-01' } }))).some((e) => /agent_identity_project_id/.test(e)));
});

test('the permanent ledger lock needs an explicit acknowledgement', () => {
  const errs = (gcp) => provider.validate(toProviderConfig(rec({ gcp: { project_id: 'acme-factory-01', ...gcp } }))).filter((e) => /lock_ledger_retention/.test(e));
  assert.equal(vars(rec()).lock_ledger_retention, false);
  assert.equal(errs({ lock_ledger_retention: true }).length, 1);
  assert.deepEqual(errs({ lock_ledger_retention: true, acknowledge_permanent_ledger_lock: true }), []);
});

test('the installer warns while no perimeter is enforced', () => {
  const perimeter = { access_policy_id: '123456', mode: 'enforced', operators: ['user:admin@acme.test'] };
  const warn = (p) => provider.warnings(toProviderConfig(rec({ gcp: { project_id: 'acme-factory-01', ...(p ? { perimeter: p } : {}) } }))).join('\n');
  assert.match(warn(), /perimeter/);
  assert.match(warn({ ...perimeter, mode: 'dry_run' }), /dry_run/);
  assert.doesNotMatch(warn(perimeter), /perimeter/);
  assert.deepEqual(vars(rec({ gcp: { project_id: 'acme-factory-01', perimeter } })).perimeter, perimeter);
  assert.ok(provider.validate(toProviderConfig(rec({ gcp: { project_id: 'acme-factory-01', perimeter: { ...perimeter, operators: [] } } }))).some((e) => /perimeter/.test(e)));
});
