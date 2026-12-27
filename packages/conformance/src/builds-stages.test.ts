// DESIGN_AUTHORITY.md §6.8 L3, §6.14 SK1: which identity each build stage has, and what that identity may do.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { files, read } from './support.js';

const blocks = (tf: string, kind: string) => [...tf.matchAll(new RegExp(`resource "${kind}" "(\\w+)" \\{[\\s\\S]*?\\n\\}`, 'g'))].map((m) => ({ name: m[1], text: m[0] }));

describe('L3 S1 submitted code never runs beside a credential (AWS)', () => {
  const tf = read('landing-zones/aws/codebuild.tf');
  const role = Object.fromEntries(blocks(tf, 'aws_codebuild_project').map((b) => [b.name, /service_role\s*=\s*aws_iam_role\.(\w+)\.arn/.exec(b.text)?.[1]]));

  it('L3 every build project has the identity of its stage', () => {
    assert.deepEqual(role, {
      factory_agent_fetcher: 'codebuild_source',
      factory_agent_builder: 'codebuild_sandbox',
      factory_agent_publisher: 'codebuild',
      factory_skills_builder: 'codebuild',
      factory_skill_checker: 'codebuild_skill_checker',
      factory_skill_tester: 'codebuild_sandbox',
    });
  });

  it('L3 SK1 what runs submitted code is only in the sandbox projects', () => {
    const scripts = (text: string) => text.replace(/\$\{indent\(8, file\("\$\{path\.module\}\/([^"]+)"\)\)\}/g, (_, rel) => read(`landing-zones/aws/${rel}`));
    for (const { name, text } of blocks(tf, 'aws_codebuild_project')) {
      const runs = /npm (?:ci|test|install)|python3? -m (?:pytest|unittest)|pip install|docker build (?!--network none|--label)|python3 \/tmp\/skill_test\.py/.test(scripts(text));
      assert.equal(runs, role[name] === 'codebuild_sandbox', name);
    }
  });

  it('S1 L3 the sandbox role has one policy, which only writes its log; no other file adds to it', () => {
    const grants = files('landing-zones/aws', (rel) => rel.endsWith('.tf')).flatMap((rel) => [...read(rel).matchAll(/(?:(?<!service_)role\s*=|roles\s*=)[^\n]*codebuild_sandbox[^\n]*/g)].map((m) => `${rel}: ${m[0].trim()}`));
    assert.deepEqual(grants, ['landing-zones/aws/codebuild.tf: role = aws_iam_role.codebuild_sandbox.id']);
    assert.doesNotMatch(/handoff_access = \{[\s\S]*?\n {2}\}/.exec(tf)![0], /sandbox/, 'nor may it touch the hand-off bucket');
    assert.match(tf, /Statement = local\.sandbox_build_statements/);
    const statements = /sandbox_build_statements = \[([\s\S]*?)\n {2}\]/.exec(tf)?.[1] ?? '';
    assert.deepEqual([...statements.matchAll(/"([a-z0-9-]+:[A-Za-z*]+)"/g)].map((m) => m[1]), ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents']);
  });

  it('L3 no identity holds both the source token and the right to push', () => {
    for (const { name, text } of blocks(tf, 'aws_iam_role_policy')) {
      assert.ok(!(/GetSecretValue/.test(text) && /agent_image_push_statements|ecr:PutImage/.test(text)), name);
    }
  });
});

describe('L3 S1 submitted code never runs beside a credential (Google Cloud)', () => {
  const all = files('landing-zones/gcp', (rel) => rel.endsWith('.tf')).map((rel) => read(rel)).join('\n');

  it('S1 L3 the sandbox account may write its log, and nothing else', () => {
    const grants = [...all.matchAll(/resource "(google_\w+_iam_member)" "(\w+)" \{[\s\S]*?\n\}/g)].filter((m) => /member\s*=\s*"serviceAccount:\$\{google_service_account\.cb_sandbox\.email\}"/.test(m[0]));
    assert.deepEqual(grants.map((m) => `${m[1]} ${/role\s*=\s*"([^"]+)"/.exec(m[0])?.[1]}`), ['google_project_iam_member roles/logging.logWriter']);
  });

  it('L3 the account that may push holds neither the source token nor the skill checker’s', () => {
    const token = [...all.matchAll(/resource "google_secret_manager_secret_iam_member" "\w*source_token" \{[\s\S]*?\n\}/g)].map((m) => /google_service_account\.(\w+)\.email/.exec(m[0])?.[1]).sort();
    assert.deepEqual(token, ['cb_source', 'control_plane', 'skill_checker'].filter((n) => token.includes(n)));
    assert.ok(!token.includes('cloudbuild') && !token.includes('cb_sandbox'));
  });
});
