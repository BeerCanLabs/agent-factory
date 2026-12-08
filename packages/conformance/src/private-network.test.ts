// Private network (Dale, 7 Dec 2026): no public IPs on any service, agents on no-egress subnets, only the named
// front-door hosts reach a service, an explicit egress mode, and stateful resources that Terraform may never destroy.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { read } from './support.js';

const lz = (f: string) => read(`landing-zones/aws/${f}`);

describe('AWS landing zone private network', () => {
  it('no ECS service gets a public IP', () => {
    assert.doesNotMatch(lz('ecs.tf'), /assign_public_ip\s*=\s*true/);
  });
  it('the service subnets have no IGW route; only the edge table does', () => {
    const net = lz('network.tf');
    assert.match(net, /resource "aws_route_table" "service_private" \{[^}]*route\s*=\s*\[\]/);
    assert.match(net, /resource "aws_route_table_association" "service" \{[^}]*aws_route_table\.service_private\.id/);
    assert.match(net, /resource "aws_route_table" "agents" \{[^}]*route\s*=\s*\[\]/);
  });
  it('the load balancer lives in the edge subnets and 404s unknown hosts', () => {
    const alb = lz('alb.tf');
    assert.match(alb, /subnets\s*=\s*aws_subnet\.edge\[\*\]\.id/);
    assert.match(alb, /resource "aws_lb_listener" "https" \{[\s\S]*?default_action \{\s*type = "fixed-response"[\s\S]*?status_code\s*=\s*"404"/);
    assert.doesNotMatch(alb, /dalesackrider|beercanlabs\.com/, 'no deployment hostnames in the module');
  });
  it('egress defaults to dual_homed and no egress needs an explicit acknowledgement', () => {
    const vars = lz('variables.tf');
    assert.match(vars, /variable "egress_mode" \{[\s\S]*?default\s*=\s*"dual_homed"/);
    assert.match(vars, /var\.egress_mode != "none" \|\| var\.acknowledge_no_egress/);
    assert.doesNotMatch(lz('egress.tf'), /associate_public_ip_address\s*=\s*true/);
  });
  it('the control plane is told which hosts it may answer', () => {
    assert.match(lz('ecs.tf'), /FACTORY_ALLOWED_HOSTS/);
  });
  it('stateful resources are protected from destroy', () => {
    const s = lz('storage.tf');
    for (const r of ['aws_s3_bucket" "mind', 'aws_s3_bucket" "ledger_worm', 'aws_s3_bucket" "config', 'aws_efs_file_system" "ledger', 'aws_ecr_repository" "repo']) {
      const block = s.slice(s.indexOf(`resource "${r}"`)).split(/\nresource /)[0];
      assert.match(block, /prevent_destroy\s*=\s*true/, r);
    }
  });
});

describe('egress_mode none is always flagged (CI)', () => {
  it('no committed tfvars or answers file sets egress_mode none without acknowledge_no_egress', async () => {
    const { execFileSync } = await import('node:child_process');
    const tracked = execFileSync('git', ['ls-files', '*.tfvars', '*.tfvars.json', '*.answers.json'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const bad = tracked.filter((f) => {
      const t = read(f);
      return /egress_mode"?\s*[=:]\s*"none"/.test(t) && !/acknowledge_no_egress"?\s*[=:]\s*true/.test(t);
    });
    for (const f of tracked.filter((f) => /egress_mode"?\s*[=:]\s*"none"/.test(read(f)))) console.warn(`::warning file=${f}::egress_mode none (no platform egress)`);
    assert.deepEqual(bad, []);
  });
});
