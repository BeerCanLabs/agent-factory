// GAP-389: a fresh install does not pre-enable unused connector egress.
// GAP-402: web search ships as the optional tavily-search package and stays off until an admin adds it.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot, read } from './support.js';

describe('optional connector packages (GAP-389)', () => {
  it('AWS and GCP fresh installs seed no connector systems and grant no unused default routes', () => {
    const awsVars = read('landing-zones/aws/variables.tf');
    assert.match(awsVars, /variable "systems_import"[\s\S]*?default\s*=\s*"\[\]"/);
    const gcpVars = read('landing-zones/gcp/variables.tf');
    assert.match(gcpVars, /variable "systems_import"[\s\S]*?default\s*=\s*"\[\]"/);
    assert.doesNotMatch(read('landing-zones/aws/ecs.tf'), /FACTORY_DEFAULT_POLICY[\s\S]{0,200}google-gmail/);
    assert.doesNotMatch(read('landing-zones/gcp/cloud_run.tf'), /FACTORY_DEFAULT_POLICY[\s\S]{0,200}google-gmail/);
    assert.doesNotMatch(read('landing-zones/aws/ecs.tf'), /FACTORY_DEFAULT_POLICY[\s\S]{0,200}tavily/);
    assert.doesNotMatch(read('landing-zones/gcp/cloud_run.tf'), /FACTORY_DEFAULT_POLICY[\s\S]{0,200}tavily/);
    assert.match(read('landing-zones/aws/ecs.tf'), /FACTORY_DEFAULT_POLICY", value = jsonencode\(\{ routes = \[\] \}\)/);
    assert.match(read('landing-zones/gcp/cloud_run.tf'), /FACTORY_DEFAULT_POLICY[\s\S]{0,80}routes = \[\]/);
    assert.doesNotMatch(awsVars, /api\.tavily\.com/);
    assert.doesNotMatch(gcpVars, /api\.tavily\.com/);
  });

  it('the connector catalog ships Gmail, Hotmail, Discord, Buzz and Tavily search, and not Slack', () => {
    const root = join(repoRoot, 'connectors');
    const ids = readdirSync(root).filter((name) => existsSync(join(root, name, 'connector.json'))).sort();
    assert.deepEqual(ids, ['buzz', 'discord', 'gmail', 'hotmail', 'tavily-search']);
    for (const id of ids) {
      const pkg = JSON.parse(readFileSync(join(root, id, 'connector.json'), 'utf8')) as { systems: unknown[] };
      assert.ok(Array.isArray(pkg.systems) && pkg.systems.length > 0, `${id} bundles system definitions`);
    }
    const search = JSON.parse(readFileSync(join(root, 'tavily-search', 'connector.json'), 'utf8')) as {
      skill?: string;
      systems: Array<{ id: string; upstream: string; credential?: { secret?: string } }>;
    };
    assert.equal(search.skill, 'skill');
    assert.equal(existsSync(join(root, 'tavily-search', 'skill', 'skill.yaml')), true);
    assert.equal(search.systems[0]?.id, 'tavily');
    assert.equal(search.systems[0]?.upstream, 'https://api.tavily.com');
    assert.equal(search.systems[0]?.credential?.secret, 'TAVILY_API_KEY');
    assert.match(read('connectors/README.md'), /Slack is not a package/);
    assert.match(read('connectors/README.md'), /tavily-search/);
    assert.match(read('connectors/README.md'), /Systems & Egress/);
    assert.match(read('connectors/README.md'), /registers that skill/);
    assert.match(read('packages/console/src/api/client.ts'), /\/connectors/);
    assert.match(read('packages/console/src/views/SystemsView.tsx'), /ConnectorPackagesPanel/);
    assert.match(read('docs/adopting/getting-started.md'), /Systems & Egress/);
    assert.match(read('packages/control-plane/src/connectors.ts'), /registerBundledSkill/);
    assert.match(read('packages/gatekeeper/src/ingress/server.ts'), /createBuzzHead/);
    assert.doesNotMatch(read('packages/gatekeeper/src/ingress/server.ts'), /createSlackAdapter/);
  });
});
