// CH-CONSOLE (#1258): the Channels screen, the guide step and the Profile link.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { ChannelsPanel } from './ChannelsView.js';
import { GuideSteps } from './SetupGuide.js';
import { ProfileView } from './ProfileView.js';
import { AuthContext } from '../auth/CloudflareAuth.js';
import { Sidebar } from '../components/Sidebar.js';
import { FIRST_RUN_STEPS } from './tour-progress.js';
import { modelStepState } from './setup-guide-model.js';
import { channelStepDone, channelsOffered, confirmRemoveText, failureText, formProblem, testMessage, emptyForm, type ChannelRow, type ChannelsClient } from './channels-model.js';

const row = (o: Partial<ChannelRow> = {}): ChannelRow => ({ id: 'slack-ops', kind: 'slack', displayName: 'Ops', credentialRef: 'SLACK_BOT_TOKEN', ...o });

/** A fake client with the control plane's behaviour: an add shows in the list, a remove takes it out. */
function fakeClient() {
  let list: ChannelRow[] = [];
  const calls: string[] = [];
  const client: ChannelsClient = {
    async listChannels() { return [...list]; },
    async addChannel(i) { calls.push('add'); const c = row({ id: `${i.kind}-${i.displayName.toLowerCase()}`, ...i }); list.push(c); return c; },
    async removeChannel(id) { calls.push('remove'); list = list.filter((c) => c.id !== id); return { ok: true }; },
    async testChannel() { calls.push('test'); return { ok: true, detail: 'Slack accepted the token' }; },
  };
  return { client, calls };
}

describe('CH-CONSOLE AC1: a fresh factory', () => {
  it('shows the empty state and the Add channel action', () => {
    const html = renderToStaticMarkup(<ChannelsPanel channels={[]} />);
    assert.match(html, /No channels are set up yet/);
    assert.match(html, />Add channel</);
  });
  it('shows the add form with kind, display name and credential reference', () => {
    const html = renderToStaticMarkup(<ChannelsPanel channels={[]} adding />);
    assert.match(html, /Kind/);
    assert.match(html, /Display name/);
    assert.match(html, /Credential reference/);
    assert.match(html, /<option value="discord">Discord/);
  });
});

describe('CH-CONSOLE AC2: add, test, remove, and the guide step', () => {
  it('an added channel is listed with Test and Remove, and can be tested then removed', async () => {
    const { client, calls } = fakeClient();
    await client.addChannel({ kind: 'slack', displayName: 'Ops', credentialRef: 'SLACK_BOT_TOKEN' });
    const rows = await client.listChannels();
    const html = renderToStaticMarkup(<ChannelsPanel channels={rows} />);
    assert.match(html, /Ops/);
    assert.match(html, />Test</);
    assert.match(html, />Remove</);
    assert.doesNotMatch(html, /No channels are set up yet/);
    const result = await client.testChannel(rows[0].id);
    assert.equal(testMessage('Ops', result), 'Ops: the test passed. Slack accepted the token');
    assert.match(renderToStaticMarkup(<ChannelsPanel channels={rows} results={{ [rows[0].id]: testMessage('Ops', result) }} />), /the test passed/);
    await client.removeChannel(rows[0].id);
    assert.deepEqual(await client.listChannels(), []);
    assert.deepEqual(calls, ['add', 'test', 'remove']);
  });
  it('a failed test says so in plain words', () => {
    assert.equal(testMessage('Ops', { ok: false, detail: 'Slack could not be reached' }), 'Ops: the test failed. Slack could not be reached');
  });
  it('remove asks first, naming the channel', () => {
    const html = renderToStaticMarkup(<ChannelsPanel channels={[row()]} removing={row()} />);
    assert.match(html, /channel-remove-confirm/);
    assert.match(html, /Remove Ops \(Slack\)\?/);
    assert.match(confirmRemoveText(row()), /show as channel removed/);
  });
  it('the guide step is done when the readiness row `channels configured` is green, and not otherwise', () => {
    assert.equal(channelStepDone([{ id: 'channels configured', status: 'green' }]), true);
    assert.equal(channelStepDone([{ id: 'channels configured', status: 'red' }]), false);
    assert.equal(channelStepDone(null), false);
    assert.equal(channelStepDone([]), false);
  });
  it('the guide draws the step with a link here, and marks it done', () => {
    const passed = modelStepState({ defaultModel: 'm', probe: { model: 'm', code: 200, at: '2026-12-14T12:00:00.000Z', ok: true }, now: new Date('2026-12-14T13:00:00.000Z') });
    const links = { onOpenChannels: () => {} };
    const open = renderToStaticMarkup(<GuideSteps state={passed} admit={{ phase: 'done' }} builderLinks={links} done={{ channels: false }} />);
    assert.match(open, /Set up chat apps/);
    assert.doesNotMatch(open, /separate story/);
    const done = renderToStaticMarkup(<GuideSteps state={passed} admit={{ phase: 'done' }} builderLinks={links} done={{ channels: true }} />);
    assert.match(done, /Open Chat apps/);
  });
  it('the tour step for channels points at the Channels screen and is done by the same row', () => {
    const step = FIRST_RUN_STEPS.find((s) => s.id === 'channels');
    assert.equal(step?.screen, 'channels');
    assert.deepEqual(step?.rows, ['channels_configured']);
    assert.equal(step?.optional, true);
    assert.equal(step?.screen, 'channels');
  });
  it('the Profile screen links an admin to Channels when only the built in link exists', () => {
    assert.match(renderToStaticMarkup(<ProfileView onOpenChannels={() => {}} />), /profile-channels-link[\s\S]*Channels screen/);
  });
});

describe('CH-CONSOLE AC3: a non-admin is not offered the screen', () => {
  it('offers it to an admin only, and the sidebar of a signed-out or non-admin person has no Channels entry', () => {
    assert.equal(channelsOffered(true), true);
    assert.equal(channelsOffered(false), false);
    const html = renderToStaticMarkup(<Sidebar currentScreen="fleet" onSelectScreen={() => {}} pendingApprovalsCount={0} activeAgentsCount={0} />);
    assert.doesNotMatch(html, />Chat apps</);
    const asAdmin = renderToStaticMarkup(
      <AuthContext.Provider value={{ user: { roles: ['admin'] } as never, activeRole: 'admin', setActiveRole: () => {}, isLoading: false, hasRole: () => true, actAs: null, setActAs: () => {} }}>
        <Sidebar currentScreen="fleet" onSelectScreen={() => {}} pendingApprovalsCount={0} activeAgentsCount={0} />
      </AuthContext.Provider>,
    );
    assert.match(asAdmin, />Chat apps</);
  });
  it('a refusal reads as admin only', () => {
    assert.equal(failureText({ status: 403 }), 'Only an admin can set up channels.');
  });
});

// Built from parts so no token-shaped literal sits in the repo (scripts/secret-scan.sh).
const FAKE_TOKEN_VALUE = ['xoxb', '1234', 'secret', 'value'].join('-');

describe('CH-CONSOLE AC4: a secret value is never shown', () => {
  it('the form asks for a reference, refuses a value that is not a name, and the list shows only the reference', () => {
    assert.match(formProblem({ ...emptyForm(), displayName: 'Ops', credentialRef: FAKE_TOKEN_VALUE }) ?? '', /not the secret value/);
    assert.equal(formProblem({ ...emptyForm(), displayName: 'Ops', credentialRef: 'SLACK_BOT_TOKEN' }), null);
    const html = renderToStaticMarkup(<ChannelsPanel channels={[row()]} adding form={{ ...emptyForm(), credentialRef: '' }} />);
    assert.match(html, /SLACK_BOT_TOKEN/);
    assert.match(html, /not the secret/);
    assert.doesNotMatch(html, /xoxb/);
  });
  it('the refused value is not echoed in the problem text', () => {
    assert.doesNotMatch(formProblem({ ...emptyForm(), displayName: 'Ops', credentialRef: FAKE_TOKEN_VALUE }) ?? '', /xoxb/);
  });
});
