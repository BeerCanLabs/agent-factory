/**
 * Multi-owner apps (Dale, 2026-11-18): an agent holds any number of GitHub Apps, one per owner (an org or a personal account),
 * beside its original ("legacy") app. Each owner app has its own secrets (`githubAppSecretNames(agentId, owner)`), and
 * the owners that have one are recorded (not secret) in the agent's `<registryDir>/github-apps/<agentId>.json`:
 *
 *   { "orgs": ["BeerCanLabs"],                                   owners the legacy app was chosen for
 *     "defaultOwner": "beercanlabs",                            optional: the owner a call with no owner uses once no original-app org is left
 *     "owners": { "getdraft": { "type": "org" }, "dsackr": { "type": "user" } } }   owners with their own app
 *
 * Keys are minted, and webhooks verified, by the owner of the repo a call or delivery is for; an owner without its own
 * app keeps using the legacy app. Owner logins are compared case-insensitively and stored lower-case.
 */
import { join } from 'node:path';
import { StateFile } from '@beercanlabs/factory-ledger';
import type { FactoryState } from './app.js';

/** A GitHub org or user login (GitHub logins never carry `_`, so `-` -> `_` in secret names cannot collide). */
export const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export type OwnerType = 'org' | 'user';
export type AppRecord = { orgs: string[]; owners: Record<string, { type: OwnerType; at?: string; by?: string }>; defaultOwner?: string; [k: string]: unknown };

// The record lives beside the registry, as the chosen-orgs file always has (not the Registrar's agent records).
export const appsDir = (s: FactoryState) => (s.registryDir ? join(s.registryDir, 'github-apps') : undefined);
const recordFile = (s: FactoryState, agentId: string, report?: (m: string) => void) => {
  const d = appsDir(s);
  if (!d) return undefined;
  return new StateFile<Record<string, unknown>>(join(d, `${agentId}.json`), {
    parse: (raw) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not an app record');
      return raw as Record<string, unknown>;
    },
    ...(report ? { report } : {}),
  });
};
/** The record is read on every webhook and key request: the same damage is reported once. */
const reported = new Set<string>();

/** The agent's app record; empty lists when none was written. */
export function readAppRecord(state: FactoryState, agentId: string): AppRecord {
  // R2: a damaged record reads as its previous copy, and `writeAppRecord` refuses to replace it.
  const v = recordFile(state, agentId, (m) => { if (!reported.has(m)) (reported.add(m), console.error(m)); })?.read() ?? {};
  const orgs = Array.isArray(v.orgs) ? v.orgs.filter((o): o is string => typeof o === 'string' && OWNER.test(o)) : [];
  const owners: AppRecord['owners'] = {};
  if (v.owners && typeof v.owners === 'object' && !Array.isArray(v.owners)) {
    for (const [k, o] of Object.entries(v.owners as Record<string, unknown>)) {
      if (!OWNER.test(k) || !o || typeof o !== 'object') continue;
      const t = (o as { type?: unknown }).type;
      owners[k.toLowerCase()] = { ...(o as object), type: t === 'user' ? 'user' : 'org' };
    }
  }
  return { ...v, orgs, owners };
}

/** Writes the record (read-modify-write by the caller). Returns false when the factory has no registry dir. */
export function writeAppRecord(state: FactoryState, agentId: string, rec: AppRecord): boolean {
  const file = recordFile(state, agentId, () => undefined);
  if (!file) return false;
  file.read();
  file.write(rec);
  return true;
}

/** The owner's own app, when the agent has one recorded for that owner. */
export function ownerApp(state: FactoryState, agentId: string, owner: string): { owner: string; type: OwnerType } | undefined {
  const lower = owner.toLowerCase();
  const o = readAppRecord(state, agentId).owners[lower];
  return o ? { owner: lower, type: o.type } : undefined;
}

/** Every owner with its own app. */
export function ownerApps(state: FactoryState, agentId: string): Array<{ owner: string; type: OwnerType }> {
  return Object.entries(readAppRecord(state, agentId).owners).map(([owner, o]) => ({ owner, type: o.type }));
}

/**
 * Jury #522 B1: the owners the agent's original app serves: the chosen `orgs` minus any owner with its own app (an owner
 * app owner can also land in `orgs`, e.g. through the installations route). A call with no owner (GraphQL with no hint)
 * defaults only to these, so adding owner apps never makes the original app's default ambiguous.
 */
export function legacyOrgs(state: FactoryState, agentId: string): string[] {
  const rec = readAppRecord(state, agentId);
  const out: string[] = [];
  for (const o of rec.orgs) {
    const lower = o.toLowerCase();
    if (rec.owners[lower] || out.some((x) => x.toLowerCase() === lower)) continue;
    out.push(o);
  }
  return out;
}

/**
 * #523 R1: the owner a call with no owner defaults to when the original app serves no org (every one moved to its own
 * app), so migrating the last original-app org does not make two or more owner apps ambiguous. It is recorded by the
 * migrate that emptied the original app's list, or set in the record. Only an owner that still has its own app counts.
 */
export function defaultOwner(state: FactoryState, agentId: string): string | undefined {
  const rec = readAppRecord(state, agentId);
  const d = typeof rec.defaultOwner === 'string' ? rec.defaultOwner.toLowerCase() : undefined;
  return d && rec.owners[d] ? d : undefined;
}

/**
 * #523 R2: the login of the owner a delivery is for (its repository's owner), or undefined when the payload names no
 * repository (an org or installation event).
 */
export function deliveryOwner(payload: unknown): string | undefined {
  const repo = payload && typeof payload === 'object' ? (payload as { repository?: unknown }).repository : undefined;
  if (!repo || typeof repo !== 'object') return undefined;
  const r = repo as { full_name?: unknown; owner?: unknown };
  const login = r.owner && typeof r.owner === 'object' ? (r.owner as { login?: unknown }).login : undefined;
  const fromName = typeof r.full_name === 'string' ? r.full_name.split('/')[0] : undefined;
  const owner = typeof login === 'string' && login ? login : fromName;
  return owner && OWNER.test(owner) ? owner.toLowerCase() : undefined;
}
