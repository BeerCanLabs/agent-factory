// DESIGN_AUTHORITY.md §6.12 — operator access. A1: only the identity-aware proxy reaches the platform.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { files, read } from './support.js';

/** Every `aws_vpc_security_group_ingress_rule` block and inline `ingress {}` block in the AWS landing zone. */
function ingressBlocks(): { where: string; text: string }[] {
  const out: { where: string; text: string }[] = [];
  for (const f of files('landing-zones/aws', (p) => p.endsWith('.tf'))) {
    const text = read(f);
    for (const m of text.matchAll(/resource "aws_vpc_security_group_ingress_rule" "([^"]+)" \{[\s\S]*?\n\}/g)) out.push({ where: `${f} ${m[1]}`, text: m[0] });
    for (const m of text.matchAll(/^\s*ingress\s*\{[\s\S]*?\n\s*\}/gm)) out.push({ where: `${f} inline ingress`, text: m[0] });
  }
  return out;
}

describe('A1 one front door (AWS landing zone)', () => {
  it('no ingress rule is open to the whole internet', () => {
    const open = ingressBlocks().filter((b) => /0\.0\.0\.0\/0|::\/0/.test(b.text)).map((b) => b.where);
    assert.deepEqual(open, []);
  });

  it('the load balancer accepts only the sources chosen by ingress_mode', () => {
    const alb = ingressBlocks().filter((b) => /security_group_id\s*=\s*aws_security_group\.alb\.id/.test(b.text));
    assert.ok(alb.length > 0, 'no load balancer ingress rule found');
    for (const b of alb) assert.match(b.text, /local\.alb_sources_v[46]/, `${b.where} admits a source other than the ingress_mode sources`);
    const albTf = read('landing-zones/aws/alb.tf');
    assert.match(albTf, /alb_sources_v4\s*=\s*var\.existing_vpc_service_placement == "island" \? local\.island_front_door_subnet_cidrs : var\.ingress_mode == "open" \? \["0\.0\.0\.0\/0"\] : var\.ingress_cidrs/);
    assert.match(albTf, /alb_sources_v6\s*=\s*var\.existing_vpc_service_placement == "island" \? \[\] : var\.ingress_mode == "open" \? \["::\/0"\] : \[\]/);
    assert.equal((albTf.match(/0\.0\.0\.0\/0/g) ?? []).length, 1, 'the only any-source literal is the open-mode branch');
    const network = read('landing-zones/aws/network.tf');
    assert.doesNotMatch(network, /^\s*\w+\s*=\s*\[aws_security_group\.alb\.id,/m, 'network.tf opens a port on the load balancer');
  });

  it('ingress_mode is an explicit choice and ingress_cidrs refuses /0 in both AWS and GCP landing zones', () => {
    for (const path of ['landing-zones/aws/variables.tf', 'landing-zones/gcp/variables.tf']) {
      const text = read(path);
      const v = text.match(/variable "ingress_cidrs" \{[\s\S]*?\n\}/)?.[0] ?? '';
      assert.ok(v, `${path}: variable ingress_cidrs is not declared`);
      assert.match(v, /\/0\$/, `${path}: ingress_cidrs validation must refuse /0`);
      const mode = text.match(/variable "ingress_mode" \{[\s\S]*?\n\}/)?.[0];
      if (mode) {
        assert.doesNotMatch(mode, /\bdefault\b/, `${path}: ingress_mode is a deployment choice and has no default`);
        assert.match(mode, /"cloudflare", "cidrs", "open"/, `${path}: ingress_mode must be cloudflare, cidrs or open`);
        assert.match(v, /var\.ingress_mode == "open"/, `${path}: ingress_cidrs must be empty in open mode and non-empty otherwise`);
      } else {
        assert.doesNotMatch(v, /\bdefault\b/, `${path}: ingress_cidrs must have no default`);
      }
    }
  });

  it('the GCP landing zone restricts Cloud Run ingress to internal + LB and protects the LB with Cloud Armor', () => {
    const cr = read('landing-zones/gcp/cloud_run.tf');
    assert.doesNotMatch(cr, /INGRESS_TRAFFIC_ALL/, 'no Cloud Run service may accept direct internet traffic');
    const lb = read('landing-zones/gcp/lb.tf');
    assert.match(lb, /resource "google_compute_security_policy" "front_door"/);
    assert.match(lb, /chunklist\(var\.ingress_cidrs/);
    assert.match(lb, /action\s*=\s*"deny\(403\)"/);
  });

  it('the GCP load balancer answers only auth. and api. hosts and returns 404 for every other host', () => {
    const lb = read('landing-zones/gcp/lb.tf');
    const um = lb.match(/resource "google_compute_url_map" "front_door" \{[\s\S]*?\n\}/)?.[0] ?? '';
    assert.ok(um, 'url map not found');
    assert.match(um, /default_route_action \{\s*fault_injection_policy \{\s*abort \{\s*http_status = 404\s*percentage\s*= 100/);
    assert.equal((um.match(/host_rule \{/g) ?? []).length, 1);
    assert.match(um, /hosts\s*=\s*local\.lb_hosts/);
    assert.match(lb, /core_hosts\s*=\s*\[local\.auth_hostname, local\.api_hostname\]/);
    assert.match(lb, /lb_hosts\s*=\s*distinct\(concat\(local\.core_hosts, var\.extra_public_hostnames\)\)/);
    assert.match(read('landing-zones/gcp/variables.tf'), /variable "extra_public_hostnames" \{[\s\S]*?default\s*=\s*\[\]/);
    assert.match(lb, /certificate_map_entry" "front_door" \{\s*for_each\s*=\s*local\.lb_enabled \? toset\(local\.cert_hosts\)/, 'every served host needs a cert map entry');
    assert.match(read('landing-zones/gcp/cloud_run.tf'), /name\s*=\s*"FACTORY_ALLOWED_HOSTS"/);
  });

  it('GCP keeps the webhook wake path behind api. and internal run.app calls inside the VPC', () => {
    const cr = read('landing-zones/gcp/cloud_run.tf');
    assert.match(cr, /name\s*=\s*"GATEKEEPER_INGRESS_URL"\s*value\s*=\s*local\.gatekeeper_ingress_url/);
    const ing = cr.match(/resource "google_cloud_run_v2_service" "gatekeeper_ingress" \{[\s\S]*?\n\}/)?.[0] ?? '';
    assert.match(ing, /ingress\s*=\s*"INGRESS_TRAFFIC_INTERNAL_ONLY"/);
    const net = read('landing-zones/gcp/network.tf');
    assert.match(net, /dns_name\s*=\s*"run\.app\."/);
    assert.match(net, /name\s*=\s*"\*\.run\.app\."[\s\S]*?199\.36\.153\.8/);
  });
});
