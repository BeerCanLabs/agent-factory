import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isInfraCommand } from './main.js';

test('infrastructure subcommands route to the installer; status/config only with --deployment', () => {
  for (const a of [['install'], ['plan', '--deployment', 'x'], ['upgrade'], ['teardown'], ['update', '--check'], ['status', '--deployment', 'x'], ['config', 'show', '--deployment=x'], ['setup', 'code', '--deployment', 'x']])
    assert.equal(isInfraCommand(a), true, a.join(' '));
  for (const a of [[], ['status'], ['config', 'get'], ['login', '--url', 'x'], ['whoami']]) assert.equal(isInfraCommand(a), false, a.join(' '));
});
