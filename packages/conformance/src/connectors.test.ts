// GAP-388: a fresh install does not pre-enable unused connector egress.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot, read } from './support.js';

describe('optional connector packages (GAP-388)', () => {
  it('AWS and GCP fresh installs seed no connector systems and grant no unused default routes', () => {
    const awsVars = read('landing-zones/aws/variables.tf');
    assert.match(awsVars, /variable "systems_import"[\s\S]*?default\s*=\s*"\[\]"/);
    const gcpVars = read('landing-zones/gcp/variables.tf');
    assert.match(gcpVars, /variable "systems_import"[\s\S]*?default\s*=\s*"\[\]"/);
    assert.doesNotMatch(read('landing-zones/aws/ecs.tf'), /FACTORY_DEFAULT_POLICY[\s\S]{0,200}google-gmail/);
    assert.doesNotMatch(read('landing-zones/gcp/cloud_run.tf'), /FACTORY_DEFAULT_POLICY[\s\S]{0,200}google-gmail/);
    assert.match(read('landing-zones/aws/ecs.tf'), /FACTORY_DEFAULT_POLICY", value = jsonencode\(\{ routes = \[\] \}\)/);
    assert.match(read('landing-zones/gcp/cloud_run.tf'), /FACTORY_DEFAULT_POLICY[\s\S]{0,80}routes = \[\]/);
  });

  it('the connector catalog ships Gmail, Hotmail, Discord and Buzz, and not Slack', () => {
    const root = join(repoRoot, 'connectors');
    const ids = readdirSync(root).filter((name) => existsSync(join(root, name, 'connector.json'))).sort();
    assert.deepEqual(ids, ['buzz', 'discord', 'gmail', 'hotmail']);
    for (const id of ids) {
      const pkg = JSON.parse(readFileSync(join(root, id, 'connector.json'), 'utf8')) as { systems: unknown[] };
      assert.ok(Array.isArray(pkg.systems) && pkg.systems.length > 0, `${id} bundles system definitions`);
    }
    assert.match(read('connectors/README.md'), /Slack is not a package/);
    assert.match(read('packages/gatekeeper/src/ingress/server.ts'), /createBuzzHead/);
    assert.doesNotMatch(read('packages/gatekeeper/src/ingress/server.ts'), /createSlackAdapter/);
  });
});
