// DESIGN_AUTHORITY.md §6.3 E6 and S1, §6.12 A1, §6.13 R1: the Google Cloud and Compose landing zones (GAP-490 to GAP-495).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { files, read } from './support.js';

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
  const isBuilder = (b: { text: string }) => /member\s*=.*google_service_account\.(cloudbuild|skill_checker)\./.test(b.text);
  it('no build account has a project-level storage role', () => {
    for (const b of resources('google_project_iam_member').filter(isBuilder)) assert.doesNotMatch(roleOf(b.text), /storage/, b.name);
  });
  it('the builder and the skill checker may read the skill-package bucket and no other', () => {
    const grants = resources('google_storage_bucket_iam_member').filter(isBuilder);
    assert.equal(grants.length, 2);
    for (const g of grants) {
      assert.match(g.text, /bucket\s*=\s*google_storage_bucket\.skill_packages\.name/);
      assert.equal(roleOf(g.text), 'roles/storage.objectViewer');
    }
    assert.match(tf, /name\s*=\s*"FACTORY_SKILL_PACKAGES_URI"\s*value\s*=\s*"gs:\/\/\$\{google_storage_bucket\.skill_packages\.name\}\/"/);
  });
});

describe('R1 Google Cloud state is durable (GAP-491)', () => {
  const cp = resource('google_cloud_run_v2_service', 'control_plane');
  it('every state path the control plane is given is on /data; only the working ledger and caches are temporary', () => {
    const temporary = [...cp.matchAll(/name\s*=\s*"(\w+)"\s*value\s*=\s*"\/tmp\//g)].map((m) => m[1]).sort();
    assert.deepEqual(temporary, ['FACTORY_LEDGER_PATH', 'MEMORY_EPHEMERAL_DIR', 'MEMORY_STORE_DIR']);
    for (const name of ['FACTORY_GROUPS_DIR', 'FACTORY_ADDONS_DIR']) assert.match(cp, new RegExp(`name\\s*=\\s*"${name}"\\s*value\\s*=\\s*"/data/`), name);
  });
  it('checkpoints ship every minute', () => {
    assert.match(cp, /name\s*=\s*"FACTORY_LEDGER_CHECKPOINT_SECONDS"\s*value\s*=\s*"60"/);
  });
  it('the permanent retention lock is a choice and is off by default', () => {
    assert.match(variable('lock_ledger_retention'), /default\s*=\s*false/);
    assert.match(resource('google_storage_bucket', 'ledger_worm'), /is_locked\s*=\s*var\.lock_ledger_retention/);
  });
});
