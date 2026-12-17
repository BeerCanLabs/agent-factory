/**
 * ORDER (#1256): which channels (Slack, Discord and so on) an admin has set up to engage agents through. A new factory has
 * none. The channel setup surface (a separate story) fills `state.channels`; until it does this reads as none, which is
 * the truth. Linking a person's channel id is meaningless until this list is not empty.
 */
import type { FactoryState } from './app.js';

export type ChannelRegistry = { list(): string[] };

export function configuredChannels(state: Pick<FactoryState, 'channels'>): string[] {
  try {
    return [...(state.channels?.list() ?? [])];
  } catch {
    return [];
  }
}

/** At least one non-bot person has linked an id on a channel (the built-in console chat link does not count). */
export function hasLinkedPerson(state: Pick<FactoryState, 'identityLinks'>): boolean {
  try {
    return (state.identityLinks?.list() ?? []).some((l) => !l.built_in && l.provider !== 'webui' && !l.actor.startsWith('token:'));
  } catch {
    return false;
  }
}
