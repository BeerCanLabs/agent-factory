/**
 * An agent's own settings in its configuration record (DESIGN_AUTHORITY.md §6.18 CF1): the soul, the roles (what each may
 * use, E12) and the memory settings. They are an optional `agent` section of the record, counted in the content hash
 * only when present, so every record without one keeps the hash (and the image tag) it had.
 *
 * `parseAgentSettings` is strict where the cartridge reader (`rolesOf`) is forgiving: this is what a person submitted,
 * so a bad value is refused and said, never dropped. Roles are held in maps without a prototype so a skill id such as
 * `__proto__` can reach nothing. Nothing here is a grant: a role only decides which people may use what the agent's
 * policy already grants (E7, E12).
 */
import { ROLE_NAME, WEBHOOK_SIGNING_PREFIX } from '@beercanlabs/factory-contract';
import type { DeclaredRole } from './catalog.js';

export const MEMORY_ARCHETYPES = ['purpose-built', 'personal-assistant', 'team-member'] as const;
export type MemoryArchetype = (typeof MEMORY_ARCHETYPES)[number];

export type AgentMemorySettings = { archetype: MemoryArchetype; maxMessages?: number; maxChars?: number };

export type AgentSettings = {
  /** The persona and instructions, opaque text: the factory never reads it to decide anything (CF1). */
  soul?: string;
  roles?: DeclaredRole[];
  memory?: AgentMemorySettings;
  /** IANA time zone used for the agent's local clock (e.g. America/Phoenix). */
  timezone?: string;
  /**
   * #552: standing facts the owner has set (a board roster, a watch list, who is whom). They live in the versioned
   * configuration, not in the agent's memory, so a runtime or memory change can never erase them. The runtime puts them
   * in every turn's system prompt, like the soul, so they are seen for every caller: never a secret.
   */
  facts?: StandingFact[];
  /**
   * #961: how the shared runtime runs this agent: background tasks beside the chat (#937) and runtime tools it must not
   * offer. Both are narrowing only: they can switch off or limit what the runtime offers, never grant anything.
   */
  runtime?: AgentRuntimeSettings;
  /**
   * GAP-555: a webhook that starts this agent, in the shape a cartridge manifest uses. `secretRef` only names the signing
   * secret, which the Keymaster holds and the factory alone checks. Never a secret value.
   */
  triggers?: WebhookTrigger[];
};

export type WebhookTrigger = { type: 'webhook'; secretRef: string; path?: string };

const SECRET_REF = /^[A-Z][A-Z0-9_]{0,63}$/;
const TRIGGER_PATH = /^\/[A-Za-z0-9/_.-]{0,199}$/;

export function parseTriggers(input: unknown): { ok: true; triggers: WebhookTrigger[] } | { ok: false; error: string } {
  if (!Array.isArray(input) || input.length > 1) return { ok: false, error: 'triggers must be a list with at most one webhook' };
  const triggers: WebhookTrigger[] = [];
  for (const t of input) {
    if (!isObject(t)) return { ok: false, error: 'triggers[0] must be an object with type and secretRef' };
    for (const k of Object.keys(t)) if (k !== 'type' && k !== 'secretRef' && k !== 'path') return { ok: false, error: `triggers[0] has an unknown setting "${k}"` };
    if (t.type !== 'webhook') return { ok: false, error: 'triggers[0].type must be webhook: a schedule is added as a schedule, and a chat channel as a channel' };
    if (typeof t.secretRef !== 'string' || !SECRET_REF.test(t.secretRef) || t.secretRef.startsWith(WEBHOOK_SIGNING_PREFIX)) return { ok: false, error: 'triggers[0].secretRef must name the signing secret in capitals, digits and _ (at most 64); it is never the secret itself' };
    if (t.path !== undefined && (typeof t.path !== 'string' || !TRIGGER_PATH.test(t.path))) return { ok: false, error: 'triggers[0].path must start with / and use letters, digits, / _ . -' };
    triggers.push({ type: 'webhook', secretRef: t.secretRef, ...(typeof t.path === 'string' ? { path: t.path } : {}) });
  }
  return { ok: true, triggers };
}

export type AgentRuntimeSettings = {
  backgroundTasks?: { enabled?: boolean; maxConcurrent?: number; maxQueued?: number };
  excludeTools?: string[];
};

export const MAX_EXCLUDED_TOOLS = 50;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function parseRuntimeSettings(input: unknown): { ok: true; runtime: AgentRuntimeSettings } | { ok: false; error: string } {
  if (!isObject(input)) return { ok: false, error: 'runtime must be an object with backgroundTasks and/or excludeTools' };
  for (const k of Object.keys(input)) if (k !== 'backgroundTasks' && k !== 'excludeTools') return { ok: false, error: `runtime has an unknown setting "${k}"` };
  const out: AgentRuntimeSettings = {};
  if (input.backgroundTasks !== undefined) {
    const b = input.backgroundTasks;
    if (!isObject(b)) return { ok: false, error: 'runtime.backgroundTasks must be an object' };
    const bt: NonNullable<AgentRuntimeSettings['backgroundTasks']> = {};
    for (const k of Object.keys(b)) if (!['enabled', 'maxConcurrent', 'maxQueued'].includes(k)) return { ok: false, error: `runtime.backgroundTasks has an unknown setting "${k}"` };
    if (b.enabled !== undefined) {
      if (typeof b.enabled !== 'boolean') return { ok: false, error: 'runtime.backgroundTasks.enabled must be true or false' };
      bt.enabled = b.enabled;
    }
    for (const [k, lo, hi] of [['maxConcurrent', 1, 4], ['maxQueued', 0, 8]] as const) {
      const v = b[k];
      if (v === undefined) continue;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < lo || v > hi) return { ok: false, error: `runtime.backgroundTasks.${k} must be a whole number from ${lo} to ${hi}` };
      bt[k] = v;
    }
    out.backgroundTasks = bt;
  }
  if (input.excludeTools !== undefined) {
    const list = input.excludeTools;
    if (!Array.isArray(list) || list.length > MAX_EXCLUDED_TOOLS) return { ok: false, error: `runtime.excludeTools must be a list of at most ${MAX_EXCLUDED_TOOLS} tool names` };
    const names: string[] = [];
    for (const n of list) {
      if (typeof n !== 'string' || !TOOL_NAME.test(n)) return { ok: false, error: 'runtime.excludeTools has a name that is not a tool name' };
      if (!names.includes(n)) names.push(n);
    }
    out.excludeTools = names.sort();
  }
  return { ok: true, runtime: out };
}

export type StandingFact = { subject: string; fact: string; source?: string };

export const MAX_FACTS = 200;
export const MAX_FACT_SUBJECT_CHARS = 200;
export const MAX_FACT_CHARS = 2_000;
export const MAX_FACT_SOURCE_CHARS = 500;
export const MAX_FACTS_TOTAL_CHARS = 32_768;

export const MAX_SOUL_CHARS = 65_536;
export const MAX_ROLES = 50;
const SKILL_KEY = /^(\*|[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/;
const ACTION = /^(\*|[A-Za-z0-9][A-Za-z0-9._:-]{0,63})$/;

export type SettingsResult = { ok: true; settings: AgentSettings } | { ok: false; error: string };

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function actions(v: unknown, where: string): string[] | string {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > 50) return `${where} must be a list of at most 50 actions`;
  const out: string[] = [];
  for (const a of v) {
    if (typeof a !== 'string' || !ACTION.test(a)) return `${where} has an action that is not a plain name or "*"`;
    if (!out.includes(a)) out.push(a);
  }
  return out;
}

export function parseRoles(input: unknown): { ok: true; roles: DeclaredRole[] } | { ok: false; error: string } {
  if (!Array.isArray(input) || input.length > MAX_ROLES) return { ok: false, error: `roles must be a list of at most ${MAX_ROLES} roles` };
  const roles: DeclaredRole[] = [];
  const seen = new Set<string>();
  for (const r of input) {
    if (!isObject(r) || typeof r.name !== 'string' || !ROLE_NAME.test(r.name)) return { ok: false, error: 'each role needs a name of letters, digits, dash or underscore' };
    const lower = r.name.toLowerCase();
    if (seen.has(lower)) return { ok: false, error: `role "${r.name}" is defined twice (names differ only in case at most)` };
    seen.add(lower);
    if (r.description !== undefined && (typeof r.description !== 'string' || r.description.length > 500)) return { ok: false, error: `role "${r.name}" description must be text of at most 500 characters` };
    if (!isObject(r.skills)) return { ok: false, error: `role "${r.name}" needs a skills map` };
    const skills: Record<string, { allow: string[]; deny: string[] }> = Object.create(null);
    for (const [skill, rule] of Object.entries(r.skills)) {
      if (!SKILL_KEY.test(skill)) return { ok: false, error: `role "${r.name}" names "${skill}", which is not a skill id or "*"` };
      if (!isObject(rule)) return { ok: false, error: `role "${r.name}" skill "${skill}" needs allow and deny lists` };
      const allow = actions(rule.allow, `role "${r.name}" skill "${skill}" allow`);
      const deny = actions(rule.deny, `role "${r.name}" skill "${skill}" deny`);
      if (typeof allow === 'string') return { ok: false, error: allow };
      if (typeof deny === 'string') return { ok: false, error: deny };
      if (!allow.length && !deny.length) return { ok: false, error: `role "${r.name}" skill "${skill}" allows and denies nothing` };
      skills[skill] = { allow, deny };
    }
    roles.push({ name: r.name, ...(typeof r.description === 'string' && r.description ? { description: r.description } : {}), skills });
  }
  roles.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.name.localeCompare(b.name));
  return { ok: true, roles };
}

export function parseMemory(input: unknown): { ok: true; memory: AgentMemorySettings } | { ok: false; error: string } {
  if (!isObject(input)) return { ok: false, error: 'memory must be an object with an archetype' };
  const allowed = new Set(['archetype', 'maxMessages', 'maxChars']);
  for (const k of Object.keys(input)) if (!allowed.has(k)) return { ok: false, error: `memory has an unknown setting "${k}"` };
  if (typeof input.archetype !== 'string' || !(MEMORY_ARCHETYPES as readonly string[]).includes(input.archetype)) {
    return { ok: false, error: `memory.archetype must be one of ${MEMORY_ARCHETYPES.join(', ')}` };
  }
  const out: AgentMemorySettings = { archetype: input.archetype as MemoryArchetype };
  for (const k of ['maxMessages', 'maxChars'] as const) {
    const v = input[k];
    if (v === undefined) continue;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 1_000_000) return { ok: false, error: `memory.${k} must be a whole number from 1 to 1000000` };
    out[k] = v;
  }
  return { ok: true, memory: out };
}


export function parseTimezone(input: unknown): { ok: true; timezone: string } | { ok: false; error: string } {
  if (typeof input !== 'string' || !input.trim()) return { ok: false, error: 'timezone must be an IANA time zone name' };
  const timezone = input.trim();
  try {
    Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    return { ok: false, error: `unknown timezone "${timezone}"` };
  }
  return { ok: true, timezone };
}

const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;

function factText(v: unknown, where: string, max: number, oneLine: boolean): string | { error: string } {
  if (typeof v !== 'string' || !v.trim()) return { error: `${where} must be non-empty text` };
  const text = oneLine ? v.split(/\s+/).filter(Boolean).join(' ') : v.trim();
  if (text.length > max) return { error: `${where} is at most ${max} characters` };
  if (CONTROL.test(text)) return { error: `${where} must be plain text` };
  return text;
}

/** #552: the owner's standing facts, in the owner's order. A bad or duplicate fact is refused and said, never dropped. */
export function parseFacts(input: unknown): { ok: true; facts: StandingFact[] } | { ok: false; error: string } {
  if (!Array.isArray(input) || input.length > MAX_FACTS) return { ok: false, error: `facts must be a list of at most ${MAX_FACTS} facts` };
  const facts: StandingFact[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const [i, f] of input.entries()) {
    const where = `facts[${i}]`;
    if (!isObject(f)) return { ok: false, error: `${where} must be an object with subject and fact` };
    for (const k of Object.keys(f)) if (k !== 'subject' && k !== 'fact' && k !== 'source') return { ok: false, error: `${where} has an unknown field "${k}"` };
    const subject = factText(f.subject, `${where}.subject`, MAX_FACT_SUBJECT_CHARS, true);
    if (typeof subject !== 'string') return { ok: false, error: subject.error };
    const fact = factText(f.fact, `${where}.fact`, MAX_FACT_CHARS, false);
    if (typeof fact !== 'string') return { ok: false, error: fact.error };
    let source: string | undefined;
    if (f.source !== undefined && !(typeof f.source === 'string' && !f.source.trim())) {
      const s = factText(f.source, `${where}.source`, MAX_FACT_SOURCE_CHARS, true);
      if (typeof s !== 'string') return { ok: false, error: s.error };
      source = s;
    }
    const key = `${subject.toLowerCase()}\u0000${fact.toLowerCase()}`;
    if (seen.has(key)) return { ok: false, error: `${where} repeats an earlier fact about "${subject}"` };
    seen.add(key);
    total += subject.length + fact.length + (source?.length ?? 0);
    if (total > MAX_FACTS_TOTAL_CHARS) return { ok: false, error: `facts are at most ${MAX_FACTS_TOTAL_CHARS} characters in all` };
    facts.push({ subject, fact, ...(source ? { source } : {}) });
  }
  return { ok: true, facts };
}

export function parseSoul(input: unknown): { ok: true; soul: string } | { ok: false; error: string } {
  if (typeof input !== 'string' || !input.trim()) return { ok: false, error: 'soul must be non-empty text' };
  if (input.length > MAX_SOUL_CHARS) return { ok: false, error: `soul is at most ${MAX_SOUL_CHARS} characters` };
  if (input.includes('\0')) return { ok: false, error: 'soul must be text' };
  return { ok: true, soul: input };
}

export const SETTING_PARTS = ['soul', 'roles', 'memory', 'timezone', 'facts', 'runtime', 'triggers'] as const;
export type SettingPart = (typeof SETTING_PARTS)[number];

/**
 * A change to the settings: each key present replaces that part, `null` removes it. Anything else is refused. The result
 * is the new section (`{}` when nothing is left, which means "back to the repository").
 */
export function applySettingsChange(current: AgentSettings | undefined, change: unknown): SettingsResult {
  if (!isObject(change)) return { ok: false, error: 'the change must be an object with soul, roles, memory, timezone, facts, runtime and/or triggers' };
  for (const k of Object.keys(change)) if (!(SETTING_PARTS as readonly string[]).includes(k)) return { ok: false, error: `unknown setting "${k}"` };
  if (!Object.keys(change).length) return { ok: false, error: 'nothing to change: send soul, roles, memory, timezone, facts, runtime and/or triggers' };
  const next: AgentSettings = { ...(current ?? {}) };
  if ('soul' in change) {
    if (change.soul === null) delete next.soul;
    else {
      const r = parseSoul(change.soul);
      if (!r.ok) return r;
      next.soul = r.soul;
    }
  }
  if ('roles' in change) {
    if (change.roles === null) delete next.roles;
    else {
      const r = parseRoles(change.roles);
      if (!r.ok) return r;
      next.roles = r.roles;
    }
  }
  if ('memory' in change) {
    if (change.memory === null) delete next.memory;
    else {
      const r = parseMemory(change.memory);
      if (!r.ok) return r;
      next.memory = r.memory;
    }
  }
  if ('timezone' in change) {
    if (change.timezone === null) delete next.timezone;
    else {
      const r = parseTimezone(change.timezone);
      if (!r.ok) return r;
      next.timezone = r.timezone;
    }
  }
  if ('runtime' in change) {
    if (change.runtime === null) delete next.runtime;
    else {
      const r = parseRuntimeSettings(change.runtime);
      if (!r.ok) return r;
      if (Object.keys(r.runtime).length) next.runtime = r.runtime;
      else delete next.runtime;
    }
  }
  if ('triggers' in change) {
    if (change.triggers === null) delete next.triggers;
    else {
      const r = parseTriggers(change.triggers);
      if (!r.ok) return r;
      if (r.triggers.length) next.triggers = r.triggers;
      else delete next.triggers;
    }
  }
  if ('facts' in change) {
    // An empty list is the same as removing them: the section never holds `facts: []`.
    if (change.facts === null || (Array.isArray(change.facts) && !change.facts.length)) delete next.facts;
    else {
      const r = parseFacts(change.facts);
      if (!r.ok) return r;
      next.facts = r.facts;
    }
  }
  return { ok: true, settings: next };
}

/** Which parts differ, by name only (a ledger row and a message never carry the soul). */
export function changedParts(before: AgentSettings | undefined, after: AgentSettings | undefined): SettingPart[] {
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  return SETTING_PARTS.filter((k) => !same(before?.[k], after?.[k]));
}
