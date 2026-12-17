import { it } from 'node:test';
import assert from 'node:assert/strict';
import { channelsNotice, NO_CHANNELS_TEXT, addRefusal, profileRows, withoutLink, NOT_AVAILABLE_MESSAGE } from './profile-model.js';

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

it('ORDER AC2: with no channel set up the notice says so and who to ask; an admin also gets the setup link', () => {
  assert.match(NO_CHANNELS_TEXT, /No channels are set up yet\. Ask a factory admin/);
  assert.deepEqual(channelsNotice([], false), { text: NO_CHANNELS_TEXT, adminLink: false });
  assert.deepEqual(channelsNotice([], true), { text: NO_CHANNELS_TEXT, adminLink: true });
  assert.equal(channelsNotice(['slack'], true), null);
  assert.equal(channelsNotice(null, true), null, 'nothing is claimed before the list loads');
});
