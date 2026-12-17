// ORDER (#1256): the Profile screen's empty state when no channel is set up.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { NoChannelsNotice, ProfileView } from './ProfileView.js';

it('ORDER AC2: a person sees that no channels are set up and who to ask, with no setup link', () => {
  const html = renderToStaticMarkup(<NoChannelsNotice channels={[]} isAdmin={false} onOpenChannelSetup={() => {}} />);
  assert.match(html, /No channels are set up yet\. Ask a factory admin/);
  assert.doesNotMatch(html, /Set up a channel/);
});
it('ORDER AC2: an admin also gets a link to the channel setup step', () => {
  assert.match(renderToStaticMarkup(<NoChannelsNotice channels={[]} isAdmin onOpenChannelSetup={() => {}} />), /Set up a channel/);
});
it('says nothing once a channel exists, or before the list loads', () => {
  assert.equal(renderToStaticMarkup(<NoChannelsNotice channels={['slack']} isAdmin />), '');
  assert.equal(renderToStaticMarkup(<NoChannelsNotice channels={null} isAdmin />), '');
});

it('R1-F1: the add-link form is always offered, even before the channel list is known or when it is empty', () => {
  assert.match(renderToStaticMarkup(<ProfileView />), /aria-label="Add a channel"/);
});
