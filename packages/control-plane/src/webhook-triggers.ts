/**
 * Webhook triggers of an agent created from a configuration (GAP-555, CF1, S1, K5). The configuration names the trigger
 * and a name for its signing secret; it never holds the secret. A person supplies that through the Keymaster's
 * write-only route. The factory keeps it under a name of its own, made from the agent and the name in the configuration,
 * so no two agents share one and no agent, skill or policy can declare it: it is checked here and delivered nowhere.
 */
import { createHash } from 'node:crypto';
import { WEBHOOK_SIGNING_PREFIX } from '@beercanlabs/factory-contract';
import type { AgentRecord, AgentSettings } from '@beercanlabs/factory-registrar';
import type { FactoryState } from './app.js';

/**
 * The name the signing secret is stored under. The hash keeps ids that differ only in punctuation apart, and comes last
 * because a landing zone may refuse the control plane names that end like a provider's key.
 */
export function webhookSecretName(agentId: string, secretRef: string): string {
  const plain = agentId.toUpperCase().replace(/[^A-Z0-9]/g, '_').slice(0, 40);
  const hash = createHash('sha256').update(`${agentId}\0${secretRef}`).digest('hex').slice(0, 16).toUpperCase();
  return `${WEBHOOK_SIGNING_PREFIX}${plain}_${secretRef}_${hash}`;
}

/** The webhook trigger in the agent's configuration now, if it has one. Read each time, so a removed one stops at once. */
function configuredWebhook(state: FactoryState, agent: AgentRecord): { secretRef: string } | undefined {
  if (agent.createdFrom !== 'configuration') return undefined;
  return state.configs?.current(agent.id)?.agent?.triggers?.find((t) => t.type === 'webhook');
}

/** The stored name of the secret that signs this agent's deliveries, when its configuration has a webhook trigger. */
export function configuredWebhookSecret(state: FactoryState, agent: AgentRecord): string | undefined {
  const trigger = configuredWebhook(state, agent);
  return trigger && webhookSecretName(agent.id, trigger.secretRef);
}

/** The stored name of the secret that signs this agent's deliveries, wherever its trigger is written down. */
export function webhookSecretOf(state: FactoryState, agent: AgentRecord): string | undefined {
  const trigger = agent.triggers?.find((t) => t.type === 'webhook');
  return configuredWebhookSecret(state, agent) ?? (trigger?.type === 'webhook' ? trigger.secretRef : undefined);
}

/** What the Keymaster asks a person for (K5): the signing secret, listed beside the credentials the agent declares. */
export function webhookCredentials(state: FactoryState, agent: AgentRecord): Array<{ name: string; description: string }> {
  const trigger = configuredWebhook(state, agent);
  if (!trigger) return [];
  return [{
    name: webhookSecretName(agent.id, trigger.secretRef),
    description: `Signing secret for this agent's webhook (${trigger.secretRef}). Give the same value to the system that calls it. The factory checks it; the agent never receives it.`,
  }];
}

/**
 * Whether a change adds or alters a trigger. That widens who can start the agent, so it takes what the policy's
 * `wakeAgents` takes (`policy.set`). Removing one takes only the right to change the settings.
 */
export function addsTrigger(before: AgentSettings | undefined, after: AgentSettings | undefined): boolean {
  return Boolean(after?.triggers?.length) && JSON.stringify(before?.triggers) !== JSON.stringify(after?.triggers);
}

export const TRIGGERS_NEED_ADMIN = {
  error: 'triggers_need_admin',
  message: 'A webhook trigger lets a system outside the factory start this agent, so an admin adds or changes it.',
} as const;
export const TRIGGERS_FROM_REPOSITORY = {
  error: 'triggers_from_repository',
  message: 'This agent runs from a repository, and its triggers are in its cartridge.yaml there.',
} as const;

/** Whether a submitted configuration asks for a trigger at all (an empty list asks for none). */
export const asksForTriggers = (triggers: unknown): boolean => triggers !== undefined && triggers !== null && !(Array.isArray(triggers) && !triggers.length);
