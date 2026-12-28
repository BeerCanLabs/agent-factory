import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { agentContainerSecrets, isHeldSecret, isUnderRuntimePrefix, runtimeSecretName, runtimeSecretPrefix, secretName } from './gatekeeper-held.js';

describe('S1 gatekeeper-held secrets never reach an agent container', () => {
  const env = { FACTORY_GATEKEEPER_EGRESS_HELD_SECRETS: 'ANTHROPIC_API_KEY, OPENAI_API_KEY,NOTION_API_KEY' };

  it('drops gatekeeper-held secrets by name, path, or ARN and keeps the rest', () => {
    const declared = [
      'NOTION_API_KEY',
      'factory/prod/NOTION_API_KEY',
      'arn:aws:secretsmanager:us-east-1:000000000000:secret:factory/prod/NOTION_API_KEY-AbC123',
      'ANTHROPIC_API_KEY',
      'ARCHIE_DISCORD_BOT_TOKEN',
    ];
    assert.deepEqual(agentContainerSecrets(declared, env), ['ARCHIE_DISCORD_BOT_TOKEN']);
  });

  it('does not treat a longer name as the held one', () => {
    assert.deepEqual(agentContainerSecrets(['NOTION_API_KEY_OLD', 'MY_NOTION_API_KEY'], env), ['NOTION_API_KEY_OLD', 'MY_NOTION_API_KEY']);
  });

  it('keeps everything when nothing is gatekeeper-held', () => {
    assert.deepEqual(agentContainerSecrets(['NOTION_API_KEY'], {}), ['NOTION_API_KEY']);
  });

  it('never delivers the signing secret of a configured webhook, whoever declares it (GAP-555)', () => {
    const name = 'WEBHOOK_SIGNING_NOVA_CI_HOOK_0123456789ABCDEF';
    const declared = [name, `factory/prod/${name}`, `arn:aws:secretsmanager:us-east-1:000000000000:secret:factory/prod/${name}-AbC123`, 'MY_WEBHOOK_SIGNING_KEY'];
    assert.deepEqual(agentContainerSecrets(declared, {}), ['MY_WEBHOOK_SIGNING_KEY']);
  });

  it('parses secret names', () => {
    assert.equal(secretName('arn:aws:secretsmanager:us-east-1:000000000000:secret:factory/prod/NOTION_API_KEY-AbC123'), 'NOTION_API_KEY');
    assert.equal(secretName('factory/prod/X'), 'X');
    assert.equal(secretName('X'), 'X');
  });

  describe('E4-S3 the reserved runtime prefix is held too', () => {
    const withPrefix = { ...env, FACTORY_RUNTIME_SECRET_PREFIX: 'factory/stage/runtime/' };

    it('AC1: a secret under the reserved prefix is held, by path, ARN or relative name', () => {
      const prefix = runtimeSecretPrefix(withPrefix);
      assert.equal(prefix, 'factory/stage/runtime/');
      const held = new Set<string>();
      assert.equal(isHeldSecret('factory/stage/runtime/SLACK_TOKEN', held, prefix), true);
      assert.equal(isHeldSecret('arn:aws:secretsmanager:us-example-1:123456789012:secret:factory/stage/runtime/SLACK_TOKEN-AbC123', held, prefix), true);
      assert.equal(isHeldSecret('runtime/SLACK_TOKEN', held, prefix), true);
      assert.deepEqual(agentContainerSecrets(['factory/stage/runtime/SLACK_TOKEN', 'runtime/OTHER', 'ARCHIE_DISCORD_BOT_TOKEN'], withPrefix), ['ARCHIE_DISCORD_BOT_TOKEN']);
    });

    it('does not treat look-alike names as under the prefix', () => {
      const prefix = runtimeSecretPrefix(withPrefix);
      assert.equal(isUnderRuntimePrefix('factory/stage/runtime-other/X', prefix), false);
      assert.equal(isUnderRuntimePrefix('factory/prod/runtime/X', prefix), false);
      assert.equal(isUnderRuntimePrefix('RUNTIME_TOKEN', prefix), false);
      assert.equal(isUnderRuntimePrefix('my/runtime/X', prefix), false);
    });

    it('uses the same relative form as the landing zone: the prefix minus factory/<env>/', () => {
      assert.equal(isUnderRuntimePrefix('a/b/X', 'factory/stage/a/b/'), true);
      assert.equal(isUnderRuntimePrefix('b/X', 'factory/stage/a/b/'), false);
      assert.equal(isUnderRuntimePrefix('runtime/X', 'factory/stage/runtime/'), true);
    });

    it('AC2: names on the held list give the same result with or without the prefix', () => {
      const declared = ['NOTION_API_KEY', 'factory/prod/NOTION_API_KEY', 'ANTHROPIC_API_KEY', 'ARCHIE_DISCORD_BOT_TOKEN', 'NOTION_API_KEY_OLD'];
      assert.deepEqual(agentContainerSecrets(declared, withPrefix), agentContainerSecrets(declared, env));
      assert.deepEqual(agentContainerSecrets(declared, withPrefix), ['ARCHIE_DISCORD_BOT_TOKEN', 'NOTION_API_KEY_OLD']);
    });

    it('AC4: with the prefix unset or blank only the name list applies', () => {
      assert.equal(runtimeSecretPrefix(env), undefined);
      assert.equal(runtimeSecretPrefix({ FACTORY_RUNTIME_SECRET_PREFIX: '  ' }), undefined);
      assert.equal(runtimeSecretPrefix({ FACTORY_RUNTIME_SECRET_PREFIX: '/' }), undefined, 'a slash-only prefix is no prefix');
      assert.deepEqual(agentContainerSecrets(['/X', 'NOTION_API_KEY'], { ...env, FACTORY_RUNTIME_SECRET_PREFIX: '/' }), ['/X']);
      assert.equal(isUnderRuntimePrefix('factory/stage/runtime/X', undefined), false);
      assert.deepEqual(agentContainerSecrets(['factory/stage/runtime/X', 'NOTION_API_KEY'], env), ['factory/stage/runtime/X']);
    });
  });
});

describe('E4-S4 runtimeSecretName', () => {
  it('names a runtime credential relative to factory/<env>/, which the held check recognizes', () => {
    const prefix = 'factory/stage/runtime/';
    assert.equal(runtimeSecretName(prefix, 'NOTION_API_KEY'), 'runtime/NOTION_API_KEY');
    assert.equal(isHeldSecret(runtimeSecretName(prefix, 'NOTION_API_KEY')!, new Set(), prefix), true);
    assert.equal(runtimeSecretName(undefined, 'NOTION_API_KEY'), undefined, 'no prefix, no runtime name');
  });
});
