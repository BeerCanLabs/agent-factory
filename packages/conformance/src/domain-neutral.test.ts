// Install on any domain (Dale, 10 Dec 2026): the shipped code, Terraform, installer and tests carry no deployment's
// own hostnames. A host comes from the deployment record or the deployment's variables; a deployment's own values
// (for example BeerCanLabs' production hostnames) live in that deployment's record, never in a default.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { files, read } from './support.js';

// Hosts, projects and names that identify one deployment (submind-matrix is the GCP billing project of BeerCanLabs' own). Docs and the design record may cite BeerCanLabs' own factory as an
// example; nothing that runs, plans or tests may depend on them.
const DEPLOYMENT_SPECIFIC = /dalesackrider|submind-matrix|agent-factory\.beercanlabs\.com|factory-dashboard\.(?!example\.)[a-z0-9-]+\.[a-z]{2,}/i;

const SHIPPED_DIRS = ['packages', 'landing-zones', 'blueprints', 'scripts', 'runtimes', 'release', 'agents', 'examples'];
// These files state the rule itself (they name the host only to assert it is absent).
const SELF = new Set(['packages/conformance/src/domain-neutral.test.ts', 'packages/installer/test/custom-domain.test.mjs', 'packages/conformance/src/private-network.test.ts']);
const SCANNED = /\.(ts|tsx|mjs|cjs|js|json|tf|tfvars|yaml|yml|sh|py|tpl|html|css|md)$/;

describe('domain-neutral install', () => {
  it('no shipped file names a specific deployment host (dalesackrider.com and friends)', () => {
    const hits: string[] = [];
    for (const dir of SHIPPED_DIRS) {
      for (const f of files(dir, (p) => SCANNED.test(p) && !SELF.has(p))) {
        read(f).split('\n').forEach((line, i) => {
          if (DEPLOYMENT_SPECIFIC.test(line)) hits.push(`${f}:${i + 1}: ${line.trim().slice(0, 120)}`);
        });
      }
    }
    assert.deepEqual(hits, [], 'move the value into the deployment record / variables, or use example.com in samples and tests');
  });

  it('the console and the Overworld head have no default API origin', () => {
    for (const f of ['packages/console/src/lens/return-to.ts', 'packages/overworld/src/lens.ts']) {
      assert.doesNotMatch(read(f), /DEFAULT_NECK_ORIGIN/, f);
      assert.doesNotMatch(read(f), /startsWith\('api\.'\)/, `${f}: a renamed api hostname must be accepted`);
    }
  });

  it('each landing zone gives the console its own api hostname as FACTORY_API_ORIGIN', () => {
    assert.match(read('landing-zones/aws/ecs.tf'), /name = "FACTORY_API_ORIGIN", value = "https:\/\/\$\{var\.api_hostname\}"/);
    assert.match(read('landing-zones/gcp/cloud_run.tf'), /name\s+=\s+"FACTORY_API_ORIGIN"\s+value\s+=\s+local\.api_hostname != "" \? "https:\/\/\$\{local\.api_hostname\}" : ""/);
  });

  it('CORS denials and the GCP billing project come from configuration, empty by default', () => {
    assert.doesNotMatch(read('packages/control-plane/src/app.ts'), /\/factory-dashboard\/i\.test/, 'no built-in denied host name');
    assert.match(read('packages/control-plane/src/index.ts'), /corsDeniedOrigins: parseLoginAllowedOrigins\(process\.env\.FACTORY_CORS_DENIED_ORIGINS\)/);
    assert.match(read('packages/gatekeeper/src/egress/main.ts'), /gcpBillingProject: gcpBillingProjectFromEnv\(process\.env\.FACTORY_GCP_BILLING_PROJECT\)/);
    assert.doesNotMatch(read('packages/gatekeeper/src/egress/gcp-billing.ts'), /GCP_BILLING_PROJECT\s*=\s*'/, 'no built-in billing project');
    const defaultOf = (f: string, name: string) => read(f).match(new RegExp(`variable "${name}" \\{[\\s\\S]*?default\\s*=\\s*(\\[\\]|"")`))?.[1];
    assert.equal(defaultOf('landing-zones/aws/variables.tf', 'cors_denied_origins'), '[]');
    assert.equal(defaultOf('landing-zones/aws/variables.tf', 'gcp_billing_project'), '""');
    assert.equal(defaultOf('landing-zones/gcp/variables.tf', 'gcp_billing_project'), '""');
    assert.match(read('landing-zones/aws/ecs.tf'), /name = "FACTORY_CORS_DENIED_ORIGINS", value = join\(",", var\.cors_denied_origins\)/);
    assert.match(read('landing-zones/aws/ecs.tf'), /name = "FACTORY_GCP_BILLING_PROJECT", value = var\.gcp_billing_project/);
    assert.match(read('landing-zones/gcp/egress.tf'), /FACTORY_GCP_BILLING_PROJECT=\$\{var\.gcp_billing_project\}/);
  });

  it('landing-zone defaults and the installer propose only generic names (api./auth./factory. under the base domain)', () => {
    for (const f of files('landing-zones', (p) => /\.tf$/.test(p))) {
      for (const m of read(f).matchAll(/default\s*=\s*"([^"]*\.[a-z]{2,}[^"]*)"/g)) {
        assert.doesNotMatch(m[1]!, /^[a-z0-9.-]+\.(com|org|net|ai|io|dev)$/i, `${f}: default host ${m[1]} would name a specific domain`);
      }
    }
  });
});
