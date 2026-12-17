// CH-CONSOLE (#1258): the Channels screen's rules, with no React so they are testable. The control plane enforces every call.
import { doneStepIds, type ProgressRow } from './tour-progress.js';

export const CHANNEL_KINDS = ['slack', 'discord'] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

export const KIND_LABELS: Record<ChannelKind, string> = { slack: 'Slack', discord: 'Discord' };

/** One channel as the list route returns it. It names a stored credential; it never carries the secret. */
export interface ChannelRow {
  id: string;
  kind: ChannelKind;
  displayName: string;
  credentialRef: string;
  addedAt?: string;
}

export interface ChannelsClient {
  listChannels(): Promise<ChannelRow[]>;
  addChannel(input: { kind: ChannelKind; displayName: string; credentialRef: string }): Promise<ChannelRow>;
  removeChannel(id: string): Promise<unknown>;
  testChannel(id: string): Promise<{ ok: boolean; detail?: string }>;
}

export const EMPTY_TEXT = 'No channels are set up yet';

/** The screen is for admins. A person who is not one is never offered it, and a deep link to it shows nothing. */
export function channelsOffered(isAdmin: boolean): boolean {
  return isAdmin;
}

export interface ChannelForm {
  kind: ChannelKind;
  displayName: string;
  credentialRef: string;
}

export const emptyForm = (): ChannelForm => ({ kind: 'slack', displayName: '', credentialRef: '' });

/** A form that can be sent. The credential reference is the name of a stored credential, never the secret itself. */
export function formProblem(f: ChannelForm): string | null {
  if (!f.displayName.trim()) return 'Give the channel a name people recognise.';
  if (!/^[A-Za-z][A-Za-z0-9_]{1,127}$/.test(f.credentialRef.trim())) {
    return 'Enter the name of a stored credential (letters, digits and underscores), not the secret value.';
  }
  return null;
}

/** The test answer in plain words. */
export function testMessage(name: string, r: { ok: boolean; detail?: string }): string {
  return r.ok ? `${name}: the test passed. ${r.detail ?? ''}`.trim() : `${name}: the test failed. ${r.detail ?? 'No reason was given.'}`.trim();
}

export const confirmRemoveText = (c: Pick<ChannelRow, 'displayName' | 'kind'>) =>
  `Remove ${c.displayName} (${KIND_LABELS[c.kind]})? Agents stop using it. Ids already linked through it stay recorded and show as channel removed.`;

/** A refused call, in words. The server's message is shown as it came; it never contains a secret. */
export function failureText(e: { status?: number; message?: string; body?: Record<string, unknown> | null }): string {
  const m = typeof e.body?.message === 'string' ? e.body.message : e.message;
  if (e.status === 403) return 'Only an admin can set up channels.';
  return m || 'The call failed.';
}

/** The guide step "Set up a channel": done when the readiness row `channels configured` is green, or a channel is already listed. */
export function channelStepDone(rows: readonly ProgressRow[] | null | undefined, channelCount: number | null = null): boolean {
  const byRow = doneStepIds(rows).has('channels');
  return byRow || (channelCount !== null && channelCount > 0);
}

export const CHANNEL_STEP_TITLE = 'Set up a channel';

export const newestFirst = (rows: readonly ChannelRow[]): ChannelRow[] => [...rows].sort((a, b) => a.displayName.localeCompare(b.displayName));
