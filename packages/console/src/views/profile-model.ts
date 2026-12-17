// E6-S4: the Profile screen's rules, with no React so they are testable.
import type { IdentityProvider } from '../api/types.js';

export interface ProfileLink {
  provider: IdentityProvider;
  id: string;
  name?: string;
  built_in?: boolean;
}

export const PROVIDER_LABELS: Record<string, string> = {
  webui: 'Web console chat',
  discord: 'Discord',
  slack: 'Slack',
  teams: 'Teams',
  cli: 'CLI',
  github: 'GitHub',
  buzz: 'Buzz',
};

/** Channels a person may try to add by hand: every one but the built in web console chat. */
export const OPTIONAL_PROVIDERS = ['discord', 'slack', 'teams', 'cli', 'github', 'buzz'] as const;

export interface ProfileRow {
  key: string;
  provider: IdentityProvider;
  id: string;
  label: string;
  builtIn: boolean;
  /** The word shown next to a built in link. */
  badge: string | null;
  canUnlink: boolean;
}

/** The web console chat link is built in (made at sign-in); it is labelled so and cannot be unlinked. Built in first. */
export function profileRows(links: ProfileLink[]): ProfileRow[] {
  const rows = links.map((l) => {
    const builtIn = l.built_in === true || l.provider === 'webui';
    return {
      key: `${l.provider}:${l.id}`,
      provider: l.provider,
      id: l.id,
      label: PROVIDER_LABELS[l.provider] ?? l.provider,
      builtIn,
      badge: builtIn ? 'built in' : null,
      canUnlink: !builtIn,
    };
  });
  return rows.sort((a, b) => Number(b.builtIn) - Number(a.builtIn) || a.key.localeCompare(b.key));
}

export const NOT_AVAILABLE_MESSAGE = (provider: string) => `Linking a ${PROVIDER_LABELS[provider] ?? provider} id is not available yet.`;

/** What the add form says after a submit. The server refuses every channel until a proof flow exists (403 channel_proof_unavailable). */
export function addRefusal(provider: string, status: number, errorCode?: string): string {
  if (status === 403 && errorCode === 'channel_proof_unavailable') return NOT_AVAILABLE_MESSAGE(provider);
  if (status === 400) return 'That is not a valid id.';
  return `Could not add the link (${status}).`;
}

export const confirmUnlinkText = (row: Pick<ProfileRow, 'label' | 'id'>) => `Unlink ${row.label} (${row.id})?`;

/** After a confirmed unlink the row is gone. */
export function withoutLink(links: ProfileLink[], provider: string, id: string): ProfileLink[] {
  return links.filter((l) => !(l.provider === provider && l.id === id));
}

/** ORDER (#1256): the notice shown when no channel is set up. Linking needs a channel, and a new factory has none. */
export const NO_CHANNELS_TEXT = 'No channels are set up yet. Ask a factory admin';

export type ChannelsNotice = { text: string; adminLink: boolean };

/** `channels` is null until the list has loaded: nothing is claimed then. An admin also gets a link to the channel setup step. */
export function channelsNotice(channels: ReadonlyArray<string> | null, isAdmin: boolean): ChannelsNotice | null {
  if (channels === null || channels.length > 0) return null;
  return { text: NO_CHANNELS_TEXT, adminLink: isAdmin };
}
