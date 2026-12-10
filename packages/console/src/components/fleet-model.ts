// Which agents the console lists. Pure so a test can pin it.
import type { AgentRecord } from '../api/types.js';

/**
 * The factory's own services that used to be registered as agents (#GAP-114). They are not agents: there is no
 * cartridge, run, budget or wake. The System tab lists them so an operator still sees what the perimeter is made of.
 */
export const FACTORY_SYSTEM_SERVICES: readonly { id: string; title: string; role: string }[] = [
  { id: 'gatekeeper-ingress', title: 'Gatekeeper ingress', role: 'Front door: presence, triggers and wakes for every agent (a service inside the control plane).' },
  { id: 'keymaster', title: 'Keymaster', role: 'Credential custody: stores and injects secrets, and raises credential requests (a service inside the control plane).' },
];

/** A test fixture is a cartridge the factory runs on itself (deploy check, compose proof). Lists hide it unless asked. */
export function isFixtureAgent(agent: Pick<AgentRecord, 'fixture'>): boolean {
  return agent.fixture === true;
}

/** The agents a list shows: everything, except fixtures unless `showFixtures`. */
export function visibleAgents(agents: AgentRecord[], showFixtures: boolean): AgentRecord[] {
  return showFixtures ? agents : agents.filter((a) => !isFixtureAgent(a));
}
