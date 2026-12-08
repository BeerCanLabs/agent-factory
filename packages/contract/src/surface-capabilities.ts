/**
 * #783 (AM2, §6.15): what a surface adapter declares about itself. `private_dm: true` means the surface can open a
 * conversation that is strictly the user and the agent, one no third party can be added to or join (Dale, 30 Nov 2026:
 * "DM is any 1 on 1 communication where 3rd parties are not able to join"). A surface that does not declare it is not a
 * DM option.
 */
export type SurfaceCapabilities = {
  private_dm: boolean;
  /** #778 AC 10: true if third parties can join the conversation on this surface (never valid for 1:1 DMs). */
  joinable?: boolean;
};

/** The refusal codes of a DM delivery. */
export const DM_ERROR_CODES = [
  'surface_not_private',
  'conversation_not_private',
  'recipient_not_allowed',
  'surface_not_linked',
  'no_dm_surface',
  'dm_failed',
] as const;
export type DmErrorCode = (typeof DM_ERROR_CODES)[number];

/** Who is in a one-to-one conversation now and who ever was. Anyone beyond the person and the agent makes it a group. */
export type DmConversationParticipants = {
  current: readonly string[];
  everJoined?: readonly string[];
};

/** True only for a conversation that has only ever held `person` and `agent`. */
export function isStrictlyPrivate(p: DmConversationParticipants, person: string, agent: string): boolean {
  const allowed = new Set([person, agent]);
  return [...p.current, ...(p.everJoined ?? [])].every((who) => allowed.has(who));
}
