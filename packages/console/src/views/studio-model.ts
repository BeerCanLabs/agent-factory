import { parse as parseYaml } from 'yaml';
import { ApiError } from '../api/client.js';

/** GAP-425: the example manifest. Generic names only: no cloud account, region or provider key. */
export const STUDIO_EXAMPLE_MANIFEST = `schemaVersion: "1.0"
id: my-agent
name: "My Agent"
role: "Example assistant"

memory:
  archetype: purpose-built

runtime:
  warmDownSeconds: 300

secrets:
  requires:
    - name: DISCORD_BOT_TOKEN
      description: "Discord bot token"

egress:
  routes:
    - discord
  hosts:
    - api.github.com
`;

export type ManifestParse = { ok: true; cartridge: Record<string, unknown> } | { ok: false; reason: string };

/** Reads the manifest the person typed. The factory API takes the cartridge as an object, not as YAML text. */
export function parseStudioManifest(text: string): ManifestParse {
  let value: unknown;
  try {
    value = parseYaml(text);
  } catch (err) {
    return { ok: false, reason: `The manifest is not valid YAML: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}` };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: 'The manifest must be a set of fields such as id, name and role.' };
  }
  const cartridge = value as Record<string, unknown>;
  if (typeof cartridge.id !== 'string' || !cartridge.id.trim()) {
    return { ok: false, reason: 'The manifest needs an id, for example "id: my-agent".' };
  }
  return { ok: true, cartridge };
}

/** The body `POST /api/v1/registry/agents` reads: the cartridge, and the repository when one is given. */
export function studioRegistrationBody(cartridge: Record<string, unknown>, repo: string): { cartridge: Record<string, unknown>; repo?: string } {
  const trimmed = repo.trim();
  return { cartridge, ...(trimmed ? { repo: trimmed } : {}) };
}

export interface StudioFailure {
  headline: string;
  reasons: string[];
}

/** The server's own answer to a refused registration: its error, its message and each reason it listed. */
export function studioFailure(err: unknown): StudioFailure {
  if (err instanceof ApiError) {
    const body = err.body ?? {};
    const reasons: string[] = [];
    if (typeof body.message === 'string' && body.message) reasons.push(body.message);
    if (Array.isArray(body.reasons)) {
      for (const r of body.reasons) reasons.push(typeof r === 'string' ? r : JSON.stringify(r));
    }
    const code = typeof body.error === 'string' ? body.error : err.message;
    return { headline: `The factory did not add the agent (${code}, HTTP ${err.status}).`, reasons };
  }
  return { headline: 'The factory did not add the agent.', reasons: [err instanceof Error ? err.message : String(err)] };
}
