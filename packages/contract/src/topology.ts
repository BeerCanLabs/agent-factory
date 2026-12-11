/**
 * Overworld topology contract (issue #638, GAP-296 / TSK-377): where each agent is, decided once.
 *
 * Buildings, state rules and stations live here and the control plane serves them at `GET /api/v1/topology`. The control
 * plane also computes a `placement` for every agent record. Heads (Overworld, Garrison, Console) render that placement;
 * they keep no rule table of their own. Pixel positions, bunk art and walk paths are not part of this contract.
 */
import { z } from 'zod';

export const TOPOLOGY_BUILDING_IDS = ['barracks', 'factory', 'treasury', 'infirmary'] as const;
export const TOPOLOGY_STATES = ['sleeping', 'idle', 'working', 'hold', 'out_of_budget', 'unhealthy'] as const;
export const TOPOLOGY_PRESENCES = ['bunk', 'roaming', 'stationary'] as const;
export const TOPOLOGY_INDICATORS = ['$!', 'ERR'] as const;

export type TopologyBuildingId = (typeof TOPOLOGY_BUILDING_IDS)[number];
export type TopologyState = (typeof TOPOLOGY_STATES)[number];
export type TopologyPresence = (typeof TOPOLOGY_PRESENCES)[number];
export type TopologyIndicator = (typeof TOPOLOGY_INDICATORS)[number];

const buildingId = z.enum(TOPOLOGY_BUILDING_IDS);
const stateRule = z
  .object({
    building: buildingId,
    presence: z.enum(TOPOLOGY_PRESENCES),
    indicator: z.enum(TOPOLOGY_INDICATORS).optional(),
  })
  .strict();

export const topologySchema = z
  .object({
    version: z.literal(1),
    revision: z.string().min(1).max(64),
    buildings: z.array(z.object({ id: buildingId, label: z.string().min(1).max(64) }).strict()).min(1),
    stateRules: z
      .object({
        sleeping: stateRule,
        idle: stateRule,
        working: stateRule,
        hold: stateRule,
        out_of_budget: stateRule,
        unhealthy: stateRule,
      })
      .strict(),
    stations: z.array(
      z
        .object({
          agentId: z.string().min(1).max(128),
          building: buildingId,
          role: z.string().min(1).max(64),
          desk: z.string().min(1).max(64),
        })
        .strict(),
    ),
  })
  .strict();

export type Topology = z.infer<typeof topologySchema>;
export type TopologyStation = Topology['stations'][number];

/** Where one agent is, as the control plane computes it. */
export type Placement = {
  state: TopologyState;
  building: TopologyBuildingId;
  presence: TopologyPresence;
  /** Present when the agent holds a station (a desk): `building` is then the station's building and `presence` is stationary. */
  station?: { role: string; desk: string };
  indicator?: TopologyIndicator;
};

/**
 * An agent's budget standing, as the control plane computes it on every read with the same Treasurer check a wake uses
 * (`checkStanding`). It is never stored: raising the budget changes it on the next read. `exhausted` means a new wake is
 * refused with 402 `budget_exceeded`; `window` names the limit that is used up (`blocked` when a live run was stopped
 * for budget). `spentUsd` and `limitUsd` describe that window, or the monthly window (else daily) when the agent is in
 * good standing. `exempt` is a built-in factory actor that no budget applies to.
 */
export type BudgetStanding = {
  standing: 'ok' | 'exhausted' | 'exempt';
  window: 'perRun' | 'perDay' | 'perMonth' | 'blocked' | null;
  spentUsd: number;
  limitUsd: number | null;
};

/** The signed-off table (Dale, 2026-11-28) and the two known stations, using the registry ids `finley` and `skippy`. */
export const DEFAULT_TOPOLOGY: Topology = {
  version: 1,
  revision: '2026-11-28.1',
  buildings: [
    { id: 'barracks', label: 'Barracks' },
    { id: 'factory', label: 'The Factory' },
    { id: 'treasury', label: 'Treasury' },
    { id: 'infirmary', label: 'Infirmary' },
  ],
  stateRules: {
    sleeping: { building: 'barracks', presence: 'bunk' },
    idle: { building: 'barracks', presence: 'roaming' },
    working: { building: 'factory', presence: 'roaming' },
    hold: { building: 'factory', presence: 'roaming' },
    out_of_budget: { building: 'treasury', presence: 'roaming', indicator: '$!' },
    unhealthy: { building: 'infirmary', presence: 'roaming', indicator: 'ERR' },
  },
  stations: [
    { agentId: 'finley', building: 'treasury', role: 'Treasurer', desk: 'treasury-desk' },
    { agentId: 'skippy', building: 'factory', role: 'Factory Manager', desk: 'factory-desk' },
  ],
};

/** Parse and cross-check a topology: all six states ruled (the schema requires them), each building listed once, stations on listed buildings, one station per agent. */
export function validateTopology(input: unknown): Topology {
  const topology = topologySchema.parse(input);
  const listed = new Set(topology.buildings.map((b) => b.id));
  if (listed.size !== topology.buildings.length) throw new Error('topology lists a building twice');
  for (const state of TOPOLOGY_STATES) {
    const rule = topology.stateRules[state];
    if (!listed.has(rule.building)) throw new Error(`topology rule ${state} names unlisted building ${rule.building}`);
  }
  const seen = new Set<string>();
  for (const station of topology.stations) {
    if (!listed.has(station.building)) throw new Error(`station ${station.agentId} names unlisted building ${station.building}`);
    if (seen.has(station.agentId)) throw new Error(`agent ${station.agentId} holds two stations`);
    seen.add(station.agentId);
  }
  return topology;
}

/**
 * The placement for one agent in one state. A station decides the location (the agent sits at the desk whatever the state),
 * while the state rule still decides the indicator: a stationed agent that is out of budget or unhealthy stays at the desk
 * and shows `$!` or `ERR` instead of walking to the Treasury or Infirmary.
 */
export function placementFor(topology: Topology, agentId: string, state: TopologyState): Placement {
  const rule = topology.stateRules[state];
  const station = topology.stations.find((s) => s.agentId === agentId);
  if (station) {
    return {
      state,
      building: station.building,
      presence: 'stationary',
      station: { role: station.role, desk: station.desk },
      ...(rule.indicator ? { indicator: rule.indicator } : {}),
    };
  }
  return { state, building: rule.building, presence: rule.presence, ...(rule.indicator ? { indicator: rule.indicator } : {}) };
}
