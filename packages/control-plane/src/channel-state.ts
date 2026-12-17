/**
 * ORDER (#1256): which channels (Slack, Discord and so on) an admin has set up to engage agents through. A new factory has
 * none. The channel API (CH-API) fills `state.channels`; where it is empty this falls back to the providers that
 * already have a person linked, and reads as none on a factory with neither. Linking a person's channel id is meaningless until this list is not empty.
 */
import type { FactoryState } from './app.js';

export function configuredChannels(state: Pick<FactoryState, 'channels'> & Partial<Pick<FactoryState, 'identityLinks'>>): string[] {
  let listed: string[] = [];
  try {
    listed = [...new Set((state.channels?.list() ?? []).map((c) => c.kind))].sort();
  } catch {
    listed = [];
  }
  if (listed.length > 0) return listed;
  // A factory that already has people linked on a
  // provider plainly runs that channel, so those providers stand in for the registry.
  try {
    const seen = new Set<string>();
    for (const l of state.identityLinks?.list() ?? []) {
      if (!l.built_in && l.provider !== 'webui' && !l.actor.startsWith('token:')) seen.add(l.provider);
    }
    return [...seen].sort();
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
