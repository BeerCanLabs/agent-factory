/**
 * Credentials declared by an agent's adopted skills (E8, SK2, K5; GAP-569). A declaration alone delivers nothing and
 * never stops a run: the name joins the agent's secrets only when a factory admin stores its value for this agent.
 * Secret names are factory-wide, and an agent owner can publish a private skill that names any of them, so storing
 * and delivering a skill-declared name is an admin's decision.
 */
import type { SecretDeclaration } from '@beercanlabs/factory-contract';
import { declaredCredentials, type AgentRecord } from '@beercanlabs/factory-registrar';
import type { FactoryState } from './app.js';
import { skillRegistry } from './skills.js';

/** The credentials the agent's adopted skills declare that the agent does not already declare for itself. */
export function skillCredentials(state: FactoryState, agent: AgentRecord): SecretDeclaration[] {
  const adopted = state.configs?.current(agent.id)?.skills ?? [];
  if (!adopted.length) return [];
  const bound = new Set(agent.skillSecrets ?? []);
  const own = new Set(declaredCredentials(agent).map((d) => d.name).filter((n) => !bound.has(n)));
  const out = new Map<string, SecretDeclaration>();
  const registry = skillRegistry(state);
  for (const skill of adopted) {
    for (const c of registry.get(skill.id, skill.version)?.manifest?.requires?.credentials ?? []) {
      if (!own.has(c.name) && !out.has(c.name)) out.set(c.name, { ...c });
    }
  }
  return [...out.values()];
}

/** Adds a stored skill credential to the secrets the agent's compute is given. False when it was already there. */
export function bindSkillSecret(agent: AgentRecord, name: string): boolean {
  if (agent.requires.includes(name)) return false;
  agent.requires = [...agent.requires, name];
  if (!agent.ungated.includes(name)) agent.ungated = [...agent.ungated, name];
  agent.skillSecrets = [...(agent.skillSecrets ?? []), name];
  return true;
}

/** Drops bound credentials that no adopted skill declares any more. True when the agent record changed. */
export function pruneSkillSecrets(state: FactoryState, agent: AgentRecord): boolean {
  if (!agent.skillSecrets?.length) return false;
  const declared = new Set(skillCredentials(state, agent).map((d) => d.name));
  const gone = new Set(agent.skillSecrets.filter((n) => !declared.has(n)));
  if (!gone.size) return false;
  agent.requires = agent.requires.filter((n) => !gone.has(n));
  agent.ungated = agent.ungated.filter((n) => !gone.has(n));
  agent.skillSecrets = agent.skillSecrets.filter((n) => !gone.has(n));
  return true;
}
