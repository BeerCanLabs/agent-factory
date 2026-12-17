/**
 * X1204: whether a person has seen the first-sign-in welcome and tour, and whether an admin has finished or dismissed the
 * setup tour. Kept per person on the factory (not in the browser), so skipping on one browser holds on every other.
 *
 *   GET /api/v1/me/tour                      { welcome, setup } for the caller (identity.self)
 *   PUT /api/v1/me/tour  { welcome?, setup? } set either flag; true is "seen or dismissed", false reopens it
 *
 * Stored in the control-plane data directory (`tour-seen.json`), keyed by the person's principal.
 */
import type http from 'node:http';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { json, readJson, requirePrivilege, type FactoryState } from './app.js';
import { personOf } from './identity-links.js';

export type TourSeen = { welcome: boolean; setup: boolean };

let tmpSeq = 0;

export class TourSeenStore {
  private readonly byPerson = new Map<string, TourSeen>();

  constructor(private readonly filePath?: string) {
    if (filePath && existsSync(filePath)) {
      try {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { people?: Record<string, Partial<TourSeen>> };
        for (const [who, v] of Object.entries(parsed?.people ?? {})) {
          if (v && typeof v === 'object') this.byPerson.set(who, { welcome: v.welcome === true, setup: v.setup === true });
        }
      } catch {
        // An unreadable file starts empty: the worst case is a tour shown once more.
      }
    }
  }

  get(person: string): TourSeen {
    return { ...(this.byPerson.get(person) ?? { welcome: false, setup: false }) };
  }

  set(person: string, patch: Partial<TourSeen>): TourSeen {
    const next = { ...this.get(person), ...patch };
    this.byPerson.set(person, next);
    this.save();
    return { ...next };
  }

  private save(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const people: Record<string, TourSeen> = {};
    for (const [k, v] of [...this.byPerson.entries()].sort(([a], [b]) => a.localeCompare(b))) people[k] = v;
    const tmp = `${this.filePath}.${process.pid}.${++tmpSeq}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, people }, null, 2));
    renameSync(tmp, this.filePath);
  }
}

export async function handleMyTour(state: FactoryState, req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<boolean> {
  if (path !== '/api/v1/me/tour') return false;
  if (req.method !== 'GET' && req.method !== 'PUT') return false;
  const principal = await requirePrivilege(req, res, state, 'identity.self');
  if (!principal) return true;
  const store = (state.tourSeen ??= new TourSeenStore());
  const person = personOf(state, principal.actor);
  if (req.method === 'GET') return json(res, 200, store.get(person)), true;
  const body = await readJson(req);
  const patch: Partial<TourSeen> = {};
  for (const key of ['welcome', 'setup'] as const) {
    if (body[key] === undefined) continue;
    if (typeof body[key] !== 'boolean') return json(res, 400, { error: 'invalid_tour', message: `${key} must be true or false` }), true;
    patch[key] = body[key] as boolean;
  }
  return json(res, 200, store.set(person, patch)), true;
}
