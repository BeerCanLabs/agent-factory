/**
 * #964: the staff pack, the factory's house staff as configuration agents (docs/design/staff-config-agent.md).
 *
 * `agents/staff-pack/<id>/` holds a `soul.md` and a `bundle.json` (an `agent-factory.bundle/1` bundle without its soul).
 * `loadStaffPack` puts each soul into its bundle and checks it exactly as an import would (`parseBundle`), plus the
 * policy template (`validatePolicy`), and refuses a member that carries skills (the pack is configuration only, so every
 * member runs on the pinned shared runtime image). The installer seeds the pack from this (#965).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBundle } from '@beercanlabs/factory-registrar';
import { validatePolicy, type AgentPolicy } from '@beercanlabs/factory-gatekeeper/policy';

export const STAFF_PACK_IDS = ['factory-manager', 'agent-builder', 'skill-builder'] as const;

export type StaffPackMember = {
  id: string;
  /** The bundle, soul included, as `POST /api/v1/agents/import` takes it. */
  bundle: Record<string, unknown>;
  /** The policy template an admin applies (an import never applies a policy). */
  policy: AgentPolicy;
};

export function defaultStaffPackRoot(): string {
  const agentsRoot = process.env.AGENTS_ROOT || fileURLToPath(new URL('../../../agents', import.meta.url));
  return join(agentsRoot, 'staff-pack');
}

export function loadStaffPack(root = defaultStaffPackRoot()): { ok: true; members: StaffPackMember[] } | { ok: false; issues: string[] } {
  const issues: string[] = [];
  const members: StaffPackMember[] = [];
  if (!existsSync(root)) return { ok: false, issues: [`no staff pack at ${root}`] };
  const ids = readdirSync(root).filter((d) => statSync(join(root, d)).isDirectory()).sort();
  for (const want of STAFF_PACK_IDS) if (!ids.includes(want)) issues.push(`${want}: missing`);
  for (const id of ids) {
    const dir = join(root, id);
    let raw: Record<string, unknown>;
    let soul: string;
    try {
      raw = JSON.parse(readFileSync(join(dir, 'bundle.json'), 'utf8'));
      soul = readFileSync(join(dir, 'soul.md'), 'utf8');
    } catch (err) {
      issues.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    const settings = raw.settings && typeof raw.settings === 'object' ? (raw.settings as Record<string, unknown>) : {};
    if ('soul' in settings) issues.push(`${id}: the soul lives in soul.md, not bundle.json`);
    const bundle = { ...raw, settings: { ...settings, soul } };
    const parsed = parseBundle(bundle);
    if (!parsed.ok) {
      issues.push(`${id}: ${parsed.message}`);
      continue;
    }
    if (parsed.bundle.agent.id !== id) issues.push(`${id}: agent.id is ${parsed.bundle.agent.id}`);
    if (parsed.bundle.origin !== 'configuration') issues.push(`${id}: origin must be configuration`);
    if (parsed.bundle.skills.length) issues.push(`${id}: the staff pack carries no skills`);
    const policy = validatePolicy(parsed.bundle.policy ?? {});
    if (!policy.ok) {
      issues.push(`${id}: policy: ${policy.error}`);
      continue;
    }
    members.push({ id, bundle, policy: policy.policy });
  }
  return issues.length ? { ok: false, issues } : { ok: true, members };
}
