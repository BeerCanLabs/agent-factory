import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { read } from './support.js';

// S20: the plan-time tftest cannot decode the task definition JSON (computed values are unknown), so the wiring from the
// local into the control plane container environment is pinned here.
describe('S20 control plane outbound proxy wiring', () => {
  const ecs = read('landing-zones/aws/ecs.tf');
  it('the control plane container environment concatenates local.control_plane_outbound_proxy_env', () => {
    const controlPlane = ecs.slice(ecs.indexOf('name         = "control-plane"'), ecs.indexOf('local.otel,\n  ])'));
    assert.ok(controlPlane.includes('local.control_plane_outbound_proxy_env'), 'ecs.tf must add the proxy env to the control-plane container');
  });
  it('the local sets FACTORY_OUTBOUND_HTTPS_PROXY only for island placement with a non-empty input', () => {
    const local = ecs.slice(ecs.indexOf('control_plane_outbound_proxy_env = '));
    assert.match(local, /var\.existing_vpc_service_placement == "island" && var\.control_plane_outbound_https_proxy != ""/);
    assert.match(local, /name = "FACTORY_OUTBOUND_HTTPS_PROXY"/);
  });
});
