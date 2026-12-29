/**
 * Skill catalog fixtures matching `summarizeSkill` in packages/registrar/src/skills.ts.
 * `GET /api/v1/skills` versions have no `id` and no `manifest`. The full record, with both,
 * comes from `GET /api/v1/skills/:id/versions/:version`.
 */
import type { SkillSummary, SkillVersion } from '../api/types.js';

const commit = (ch: string) => ch.repeat(40);

/** One list-row version: the summary shape, with no id and no manifest. */
export function listVersion(over: Record<string, unknown> = {}): SkillSummary['versions'][number] {
  return {
    version: '1.0.4',
    status: 'pending',
    repo: 'https://github.com/example/skills',
    path: '.',
    commit: commit('c'),
    tests: 'passed',
    registeredBy: 'user:sam',
    registeredAt: '2026-12-19T20:00:00.000Z',
    ...over,
  } as SkillSummary['versions'][number];
}

export const pendingConnectManifest = {
  id: 'agent-connect',
  version: '1.0.4',
  name: 'Agent connect',
  description: 'Talk to another agent.',
  language: 'python' as const,
  entry: 'connect',
  requires: { routes: ['github'], connections: [{ provider: 'github', scopes: [] }], credentials: [], models: [] },
  actions: [
    { id: 'ask', route: 'factory', method: 'POST', path: '/ask', hold: true },
    { id: 'ping', route: 'factory', method: 'GET', path: '/ping', hold: false },
  ],
};

export const approvedConnectManifest = {
  ...pendingConnectManifest,
  version: '1.0.3',
  requires: { routes: [], connections: [{ provider: 'factory', scopes: [] }], credentials: [], models: [] },
  actions: [{ id: 'ask', route: 'factory', method: 'POST', path: '/ask', hold: true }],
};

export const pendingConnectRecord: SkillVersion = {
  id: 'agent-connect',
  version: '1.0.4',
  repo: 'https://github.com/example/skills',
  path: '.',
  commit: commit('c'),
  status: 'pending',
  tests: 'passed',
  registeredBy: 'user:sam',
  registeredAt: '2026-12-19T20:00:00.000Z',
  manifest: pendingConnectManifest,
};

export const approvedConnectRecord: SkillVersion = {
  id: 'agent-connect',
  version: '1.0.3',
  repo: 'https://github.com/example/skills',
  path: '.',
  commit: commit('b'),
  status: 'approved',
  tests: 'passed',
  registeredBy: 'user:sam',
  registeredAt: '2026-11-19T20:00:00.000Z',
  decidedBy: 'user:sam',
  decidedAt: '2026-11-19T20:45:00.000Z',
  reason: 'ok',
  manifest: approvedConnectManifest,
};

export const schedulesRecord: SkillVersion = {
  id: 'factory-schedules',
  version: '1.0.0',
  repo: 'https://github.com/example/skills',
  path: '.',
  commit: commit('d'),
  status: 'approved',
  tests: 'passed',
  registeredBy: 'user:sam',
  registeredAt: '2026-11-10T12:00:00.000Z',
  decidedBy: 'user:sam',
  decidedAt: '2026-11-10T13:00:00.000Z',
  manifest: {
    id: 'factory-schedules',
    version: '1.0.0',
    name: 'Factory schedules',
    description: 'Manage schedules.',
    language: 'python',
    entry: 'schedules',
    requires: { routes: [], connections: [], credentials: [], models: [] },
    actions: [],
  },
};

/** Catalog list payload: latest approved requirements on the skill, list versions without id or manifest. */
export const pendingSkillList: SkillSummary = {
  id: 'agent-connect',
  name: 'Agent connect',
  description: 'Talk to another agent.',
  latestApproved: '1.0.3',
  requires: approvedConnectManifest.requires,
  versions: [
    listVersion({
      version: '1.0.3',
      status: 'approved',
      commit: commit('b'),
      registeredAt: '2026-11-19T20:00:00.000Z',
      decidedBy: 'user:sam',
      decidedAt: '2026-11-19T20:45:00.000Z',
      reason: 'ok',
    }),
    listVersion(),
  ],
  adopters: [{ agentId: 'rosie', version: '1.0.3', state: 'requested', requestedBy: 'user:sam' }],
};

export const approvedSkillList: SkillSummary = {
  id: 'factory-schedules',
  name: 'Factory schedules',
  description: 'Manage schedules.',
  latestApproved: '1.0.0',
  defaultVersion: '1.0.0',
  requires: { routes: [], connections: [], credentials: [], models: [] },
  versions: [
    listVersion({
      version: '1.0.0',
      status: 'approved',
      commit: commit('d'),
      registeredAt: '2026-11-10T12:00:00.000Z',
      decidedBy: 'user:sam',
      decidedAt: '2026-11-10T13:00:00.000Z',
    }),
  ],
  adopters: [{ agentId: 'rosie', version: '1.0.0', state: 'approved' }],
};

export const skillVersionRecords: Record<string, SkillVersion> = {
  'agent-connect@1.0.3': approvedConnectRecord,
  'agent-connect@1.0.4': pendingConnectRecord,
  'factory-schedules@1.0.0': schedulesRecord,
};
