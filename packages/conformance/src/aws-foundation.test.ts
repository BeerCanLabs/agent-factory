// AWS foundation (GAP-480 to GAP-487): rules every AWS install tier keeps, checked over the landing zone's text.
// The plan-time halves are in landing-zones/aws/tests/foundation_*.tftest.hcl.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { files, read } from './support.js';

const strip = (s: string) => s.replace(/(^|[ \t])#[^\n]*/g, '$1');
const lz = (f: string) => strip(read(`landing-zones/aws/${f}`));
const all = files('landing-zones/aws', (x) => /^landing-zones\/aws\/[^/]+\.tf$/.test(x)).map((f) => strip(read(f))).join('\n');
const block = (src: string, type: string, name: string) => src.match(new RegExp(`resource "${type}" "${name}" \\{[\\s\\S]*?\\n\\}`))?.[0] ?? '';

/** What breaks E6 for the agent and add-on subnets in a landing-zone text. Empty when the rule holds. */
export function agentPathProblems(src: string): string[] {
  const bad: string[] = [];
  const table = block(src, 'aws_route_table', 'agents');
  if (!/\n\s*route\s*=\s*local\.agents_peering_routes\s*\n/.test(table)) bad.push('the agents route table carries more than the peering routes');
  if (!/depends_on\s*=\s*\[aws_vpc_endpoint\.interface\]/.test(table)) bad.push('the agents route table can change before the endpoints exist');
  for (const g of ['agents', 'addons']) {
    const sg = block(src, 'aws_security_group', g);
    if (!sg) bad.push(`security group ${g} not found`);
    if (/0\.0\.0\.0\/0|::\/0/.test(sg)) bad.push(`security group ${g} has an open rule`);
    if (!/security_groups\s*=\s*\[aws_security_group\.endpoints\.id\]/.test(sg)) bad.push(`security group ${g} does not name the endpoints group`);
  }
  if (/agents_subnet_cidrs|security_group\.(agents|addons)\b/.test(block(src, 'aws_security_group', 'egress_host'))) bad.push('the outbound host admits the agents');
  for (const s of ['ecr.api', 'ecr.dkr', 'logs', 'secretsmanager']) {
    if (!new RegExp(`startup_endpoint_services\\s*=\\s*\\[[^\\]]*"${s.replace('.', '\\.')}"`).test(src)) bad.push(`start-up endpoint ${s} missing`);
  }
  return bad;
}

describe('AWS foundation: every install tier', () => {
  it('E6: agent and add-on subnets have no default route and no open rule, in any endpoint mode (GAP-480)', () => {
    assert.deepEqual(agentPathProblems(all), []);
  });
  it('E6: putting either back is caught (GAP-480)', () => {
    const edit = (a: string | RegExp, b: string) => { const out = all.replace(a, b); assert.notEqual(out, all, `fixture edit ${a} applied`); return out; };
    assert.ok(agentPathProblems(edit(/(resource "aws_route_table" "agents" \{[^}]*route\s*=\s*)local\.agents_peering_routes/, '$1concat(local.agents_peering_routes, local.extra)')).length);
    for (const g of ['agents', 'addons']) {
      assert.ok(agentPathProblems(edit(new RegExp(`(resource "aws_security_group" "${g}" \\{[\\s\\S]*?)security_groups = \\[aws_security_group\\.endpoints\\.id\\]`), '$1cidr_blocks = ["0.0.0.0/0"]')).length, g);
    }
    assert.ok(agentPathProblems(edit(/(resource "aws_security_group" "egress_host" \{)/, '$1\n  ingress {\n    cidr_blocks = local.agents_subnet_cidrs\n  }')).length);
  });
});
