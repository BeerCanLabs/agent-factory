import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { docBackendFromUri } from '@beercanlabs/factory-bouncer';
import { McpOAuthStore, type McpOAuthDoc } from './mcp-oauth.js';

describe('admin OAuth client partial update keeps redirect URIs (#653)', () => {
  it('a first-party toggle without redirectUris or clientName keeps both', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tsk-653-admin-client-'));
    try {
      const store = await McpOAuthStore.open(docBackendFromUri<McpOAuthDoc>(undefined, join(dir, 'mcp-oauth')));
      await store.upsertAdminClient({
        clientId: 'mcpc_test_partial',
        clientName: 'Grok Bot',
        redirectUris: ['https://connector.example.com/callback'],
      });
      const { record } = await store.upsertAdminClient({ clientId: 'mcpc_test_partial', firstParty: true });
      assert.equal(record.firstParty, true);
      assert.equal(record.clientName, 'Grok Bot');
      assert.deepEqual(record.redirectUris, ['https://connector.example.com/callback']);
      assert.equal(record.blocked, false);

      const { record: blockedRec } = await store.upsertAdminClient({ clientId: 'mcpc_test_partial', blocked: true });
      assert.equal(blockedRec.blocked, true);
      assert.equal(blockedRec.firstParty, true);
      assert.deepEqual(blockedRec.redirectUris, ['https://connector.example.com/callback']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an unknown client with no name or redirect URIs is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tsk-653-admin-client-'));
    try {
      const store = await McpOAuthStore.open(docBackendFromUri<McpOAuthDoc>(undefined, join(dir, 'mcp-oauth')));
      await assert.rejects(store.upsertAdminClient({ clientId: 'mcpc_missing', firstParty: true }), /client_not_found/);
      assert.equal(store.getClient('mcpc_missing'), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
