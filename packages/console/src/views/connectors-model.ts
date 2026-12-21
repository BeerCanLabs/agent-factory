// Optional connector packages on Systems & Egress (GAP-403). Pure functions so the console can
// list, add, and grant without a second connector system and without putting secrets in the browser.
import type { AgentPolicy, AgentRecord, ConnectorPackageView, SystemSummary } from '../api/types.js';

export const CONNECTORS_HEADING = 'Optional connector packages';
export const CONNECTORS_INTRO =
  'A fresh install enables none of these. Add a package only when this factory needs that service. Adding approves its systems. It does not grant any agent those routes and does not store credentials.';
export const CONNECTOR_ADD_LABEL = 'Add package';
export const CONNECTOR_GRANT_LABEL = 'Grant to agent';
export const CONNECTOR_ADDED_LABEL = 'Added';
export const CONNECTOR_AVAILABLE_LABEL = 'Available';

/** Channel packages stay listed as optional systems. This screen does not start Discord, Buzz, or Slack tutorials. */
export const CHANNEL_TUTORIAL_IDS = ['discord', 'buzz', 'slack'] as const;

export function connectorAdded(pkg: ConnectorPackageView, systems: readonly Pick<SystemSummary, 'id'>[]): boolean {
  return pkg.systems.length > 0 && pkg.systems.every((id) => systems.some((s) => s.id === id));
}

function definitionOf(system: SystemSummary) {
  return system.activeDefinition ?? system.versions[system.versions.length - 1] ?? null;
}

/**
 * Agent-facing routes to grant after a package is added. OAuth provider systems (google, microsoft)
 * stay factory configuration; the agent is granted the service route (google-gmail, tavily, …).
 * A package whose systems have neither a credential nor a connection (Buzz) grants those system ids.
 */
export function grantRoutesFor(pkg: ConnectorPackageView, systems: readonly SystemSummary[]): string[] {
  const present = pkg.systems
    .map((id) => systems.find((s) => s.id === id))
    .filter((s): s is SystemSummary => Boolean(s));
  const facing = present
    .filter((s) => {
      const def = definitionOf(s);
      return Boolean(def?.connection || def?.credential);
    })
    .map((s) => s.id);
  if (facing.length > 0) return facing;
  return present.map((s) => s.id);
}

/** Owner-built fleet agents an admin can grant. House staff, built-ins, fixtures, and retired agents are left out. */
export function grantableAgents(agents: readonly AgentRecord[]): AgentRecord[] {
  return agents.filter(
    (a) =>
      !a.houseStaff &&
      !a.isBuiltin &&
      a.category !== 'builtin' &&
      !a.fixture &&
      a.state !== 'RETIRED_PENDING_PURGE' &&
      a.state !== 'PURGED',
  );
}

/** Merge connector routes into the agent's current policy. Other fields stay as they were. */
export function policyWithGrantedRoutes(policy: AgentPolicy, routes: readonly string[]): AgentPolicy {
  return { ...policy, routes: [...new Set([...(policy.routes ?? []), ...routes])] };
}

/** Add body: never a credential. Buzz may carry an https relay URL, which is not a secret. */
export function addConnectorBody(id: string, buzzUpstream = ''): Record<string, never> | { buzzUpstream: string } {
  if (id === 'buzz' && buzzUpstream.startsWith('https://')) return { buzzUpstream };
  return {};
}

export function addConnectorSendsSecret(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  return Object.keys(body as object).some((k) => /secret|token|key|password|credential|value/i.test(k));
}
