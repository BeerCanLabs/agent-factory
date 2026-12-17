import { it } from 'node:test';
import assert from 'node:assert/strict';
import { addRefusal, profileRows, withoutLink, NOT_AVAILABLE_MESSAGE } from './profile-model.js';

const links = [
  { provider: 'slack' as const, id: 'U123' },
  { provider: 'webui' as const, id: 'user:ada', built_in: true },
];

it('E6-S4 AC1: webui shows labelled built in, first, and cannot be unlinked', () => {
  const rows = profileRows(links);
  assert.equal(rows[0].provider, 'webui');
  assert.equal(rows[0].badge, 'built in');
  assert.equal(rows[0].canUnlink, false);
  assert.equal(rows[1].badge, null);
  assert.equal(rows[1].canUnlink, true);
});

it('E6-S4 AC2: a refused Discord add says it is not available yet', () => {
  const msg = addRefusal('discord', 403, 'channel_proof_unavailable');
  assert.equal(msg, NOT_AVAILABLE_MESSAGE('discord'));
  assert.match(msg, /not available yet/);
});

it('E6-S4 AC3: a confirmed unlink of an optional link removes it', () => {
  const after = withoutLink(links, 'slack', 'U123');
  assert.deepEqual(profileRows(after).map((r) => r.provider), ['webui']);
});
