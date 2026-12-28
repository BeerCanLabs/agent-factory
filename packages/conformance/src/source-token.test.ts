// DESIGN_AUTHORITY.md §6.3.2 S1, §6.14 SK1: the agent source token is sent only to an allowed source host. Agent and
// skill registrations name any https repository, so a build must never send the token to a host someone chose.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { read } from './support.js';

describe('S1 the source token goes only to allowed source hosts', () => {
  const tf = read('landing-zones/aws/codebuild.tf');
  const projects = [...tf.matchAll(/resource "aws_codebuild_project" "(\w+)" \{[\s\S]*?\n\}/g)];

  it('every CodeBuild project that clones registered repositories is covered', () => {
    const names = projects.map((m) => m[1]).sort();
    const holders = projects.filter((m) => /GIT_TOKEN_SECRET_ID/.test(m[0])).map((m) => m[1]).sort();
    assert.deepEqual(holders, ['factory_agent_fetcher', 'factory_skill_checker'], `only the fetch stages are given the token (L3), of ${names.join(',')}`);
  });

  for (const [block, name] of projects.map((m) => [m[0], m[1]] as const)) {
    if (!/GIT_TOKEN_SECRET_ID/.test(block)) continue;
    it(`${name} fetches the token only for an allowed host, from var.agent_source_token_hosts`, () => {
      assert.match(block, /name\s*=\s*"SOURCE_TOKEN_HOSTS"[\s\S]*?var\.agent_source_token_hosts/, 'SOURCE_TOKEN_HOSTS comes from the variable');
      // compose-skills.sh, which a buildspec may embed, is held to the same rule.
      const script = /compose-skills\.sh/.test(block) ? read('landing-zones/aws/compose-skills.sh') : '';
      const fetches = [...block.matchAll(/if \[ -n "\$GIT_TOKEN_SECRET_ID" \]([^\n]*)then/g), ...script.matchAll(/if \[ -n "\$\{GIT_TOKEN_SECRET_ID:-\}" \]([^\n]*)then/g)];
      assert.ok(fetches.length > 0, 'the build reads the token somewhere');
      for (const f of fetches) assert.match(f[1], /\[ -n "\$allowed" \]/, 'every token read is gated on the host check');
    });
  }

  it('the control plane gets the same host list as the builds (AWS & GCP)', () => {
    assert.match(read('landing-zones/aws/ecs.tf'), /name = "FACTORY_AGENT_SOURCE_TOKEN_HOSTS", value = join\(",", var\.agent_source_token_hosts\)/);
    assert.match(read('landing-zones/gcp/cloud_run.tf'), /name\s*=\s*"FACTORY_AGENT_SOURCE_TOKEN_HOSTS"[\s\S]{0,80}value\s*=\s*join\(",", var\.agent_source_token_hosts\)/);
  });

  it('both GCP Cloud Build runners gate every GIT_TOKEN_SECRET_ID read on the allowed host check', () => {
    for (const file of ['packages/property-manager/src/gcp/cloudbuild.ts', 'packages/control-plane/src/gcp/skill-checker.ts']) {
      const src = read(file);
      const fetches = [...src.matchAll(/if \[ -n "\\?\$\{?GIT_TOKEN_SECRET_ID[^"\]]*\}?" \]([^\n]*)then/g)];
      assert.ok(fetches.length > 0, `${file} reads the source token somewhere`);
      for (const f of fetches) assert.match(f[1], /\[ -n "\$allowed" \]/, `${file}: every token read is gated on the host check`);
    }
  });
});
