import { test, it } from 'node:test';
import assert from 'node:assert/strict';
import { isInfraCommand } from './main.js';

test('infrastructure subcommands route to the installer; status/config only with --deployment', () => {
  for (const a of [['install'], ['plan', '--deployment', 'x'], ['upgrade'], ['teardown'], ['update', '--check'], ['status', '--deployment', 'x'], ['config', 'show', '--deployment=x'], ['setup', 'code', '--deployment', 'x']])
    assert.equal(isInfraCommand(a), true, a.join(' '));
  for (const a of [[], ['status'], ['readiness'], ['config', 'get'], ['login', '--url', 'x'], ['whoami']]) assert.equal(isInfraCommand(a), false, a.join(' '));
});

import { BUILT_IN_COMMANDS } from './command-modules.js';
it('E5-S5 status with --deployment stays the infrastructure command, and readiness is not infrastructure or a module name', () => {
  assert.equal(isInfraCommand(['status', '--deployment', 'x']), true);
  assert.equal(isInfraCommand(['readiness']), false);
  assert.ok(BUILT_IN_COMMANDS.has('readiness') && BUILT_IN_COMMANDS.has('status'));
});
