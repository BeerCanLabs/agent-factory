import type { AgentModelAccess, ModelAccessGrant, ModelReplacedNotice } from '../api/types.js';

/**
 * Models kept for approved agents (§6.9 M6, GAP-460): the words the AI models page, an agent's Models tab and Approvals
 * use. Plain words only: a model is "kept for approved agents", an owner "asks for access", an admin "approves" or
 * "takes access away".
 */

export type RestrictedStatus = 'open' | 'approved' | 'waiting' | 'needs-approval';

/** Where this agent stands with one model. */
export function restrictedStatus(model: { name: string; restricted?: boolean }, access: AgentModelAccess | null | undefined): RestrictedStatus {
  if (!model.restricted) return 'open';
  if (access?.access.some((g) => g.model === model.name)) return 'approved';
  if (access?.pending.some((p) => p.model === model.name)) return 'waiting';
  return 'needs-approval';
}

/** The badge beside a model on the agent's Models tab; empty for a model every agent may use. */
export function restrictedBadge(status: RestrictedStatus): string {
  switch (status) {
    case 'approved':
      return 'Approved for this agent';
    case 'waiting':
      return 'Waiting for an admin';
    case 'needs-approval':
      return 'Needs approval';
    default:
      return '';
  }
}

/** Whether the owner may tick this model on the Models tab now. */
export function canChooseModel(status: RestrictedStatus): boolean {
  return status === 'open' || status === 'approved';
}

/** The line under a model the agent needs approval for. */
export function needsApprovalLine(model: string): string {
  return `${model} is kept for agents an admin has approved. Ask for access and say what this agent will use it for.`;
}

export const USE_CASE_PLACEHOLDER = 'What will this agent use it for? For example: reviewing long contracts.';

/** Why the Send button is off, or null when the request can be sent. */
export function useCaseProblem(text: string): string | null {
  const t = text.trim();
  if (!t) return 'Say what this agent will use the model for.';
  if (t.length > 2000) return 'Keep it under 2,000 characters.';
  return null;
}

export function requestSentLine(model: string): string {
  return `Asked for access to ${model}. An admin decides in Approvals.`;
}

export function approvedForLine(g: Pick<ModelAccessGrant, 'useCase'>): string {
  return `Approved for: ${g.useCase}`;
}

/** The warning an owner reads after the factory moved their agent off a model (M6(3)). */
export function replacedNoticeText(n: Pick<ModelReplacedNotice, 'model' | 'replacedBy' | 'reason'>, agentName: string): string {
  const why =
    n.reason === 'access-revoked'
      ? `An admin took away ${agentName}'s access to ${n.model}`
      : `${n.model} is now kept for agents an admin has approved`;
  if (n.replacedBy) return `${why}, so ${agentName} now uses ${n.replacedBy} instead. Ask for access to use ${n.model} again.`;
  return `${why}, so ${agentName} no longer uses it. Choose another model below, or ask for access.`;
}

// ---- the AI models page (admins) -------------------------------------------------------------------------------------

export const RESTRICT_LABEL = 'Only for approved agents';

/** What the admin is told before keeping a model for approved agents, or opening it again. */
export function restrictConfirm(model: string, restricted: boolean, defaultModel: string | null | undefined): string {
  if (!restricted) return `Every agent's owner will be able to choose ${model} again. Approvals already given stay.`;
  const instead = defaultModel ? `the default model, ${defaultModel}` : 'another model they already use';
  return `Agents that use ${model} without an approval will switch to ${instead}, and their owners will be told. Owners can then ask for access.`;
}

/** The line after the change was saved. */
export function restrictResultLine(model: string, restricted: boolean, moved: string[]): string {
  if (!restricted) return `${model} is open to every agent again.`;
  if (!moved.length) return `${model} is now only for approved agents.`;
  return `${model} is now only for approved agents. ${moved.length === 1 ? '1 agent was' : `${moved.length} agents were`} switched to another model, and their owners were told.`;
}

/** Who may use a restricted model, for the AI models page. */
export function approvedAgentsLine(count: number): string {
  if (count === 0) return 'No agent is approved yet.';
  return count === 1 ? '1 agent is approved.' : `${count} agents are approved.`;
}

export function revokeConfirm(model: string, agentName: string): string {
  return `${agentName} will stop using ${model} and switch to another model. Its owners will be told.`;
}
