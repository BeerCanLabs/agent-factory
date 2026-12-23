/**
 * "Build a skill" on the Console Skills view (#705, GAP-331).
 *
 * The console is a client (SK7, §6.5). It does not author a skill, score a trial, or hold a token.
 * `skill-builder` interviews and registers. `personal-trainer` reads `message` as `skill <id>`
 * (the same id `benchmarkHandoff` in `packages/control-plane/src/skill-training.ts` accepts).
 * Keep `trainerTurn` in lockstep with that function.
 */
import type { AgentAdoptedSkill } from '../../api/types.js';

export const SKILL_BUILDER_AGENT = 'skill-builder';
export const PERSONAL_TRAINER_AGENT = 'personal-trainer';

/** Console deep link. Stays on factory.<domain>. Never the legacy dashboard host. */
export const SYSTEMS_APPROVAL_HREF = '/?view=systems';

const SKILL_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/;
const AGENT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const BUILD_PHASES = [
  { id: 'searching', label: 'searching catalog' },
  { id: 'authoring', label: 'authoring' },
  { id: 'validating', label: 'checking it works' },
  { id: 'attached', label: 'registered & attached' },
  { id: 'proposal', label: 'optional system proposal pending' },
] as const;

export type BuildPhaseId = (typeof BUILD_PHASES)[number]['id'];
export type PhaseState = 'waiting' | 'active' | 'done' | 'attention';

export type PhaseView = { id: BuildPhaseId; label: string; state: PhaseState };

export type AttachedSkill = { skillId: string; version: string; targetAgent: string };

export type SystemProposal = { host: string; href: string };

export type BuildPresentation = {
  phases: PhaseView[];
  attached: AttachedSkill | null;
  proposal: SystemProposal | null;
  /** A builder failure. A system proposal is never reported here. */
  error: string | null;
};

const TERMINAL = new Set(['DONE', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'PRE_FLIGHT_MISSING_SECRET']);

export function runFinished(state: string | undefined): boolean {
  return Boolean(state && TERMINAL.has(state));
}

export function defaultTarget(agents: readonly { id: string }[]): string {
  return agents.find((a) => a.id === 'echo')?.id ?? agents[0]?.id ?? '';
}

/** What the signed-in session posts. The factory stamps `caller`. This object never carries a credential. */
export function skillBuilderTurn(input: { targetAgent: string; goal: string }): {
  content: string;
  message: string;
  targetAgent: string;
  goal: string;
  handoff: 'build-skill';
} {
  const targetAgent = input.targetAgent.trim();
  const goal = input.goal.trim();
  const message = [
    `Goal: ${goal}`,
    `Inputs: ${goal}`,
    'Outputs: the result of that capability',
    `Target agent: ${targetAgent}`,
    'Systems: none',
    `Search the catalog before authoring. If nothing fits, author a spec 1 skill, check its manifest and run the dry-run smoke test, register it, and attach it to ${targetAgent}.`,
  ].join('\n');
  return { content: message, message, targetAgent, goal, handoff: 'build-skill' };
}

export function skillBuilderFollowUp(text: string): { content: string; message: string; handoff: 'build-skill' } {
  const message = text.trim();
  return { content: message, message, handoff: 'build-skill' };
}

/**
 * Wake body for `personal-trainer`. `message` is the trainer's existing contract (`skill <id>`).
 * `skillId`, `version`, and `targetAgent` are the structured handoff. No secret fields.
 */
export function trainerTurn(attached: AttachedSkill):
  | {
      ok: true;
      body: {
        content: string;
        message: string;
        skillId: string;
        version: string;
        targetAgent: string;
        handoff: 'benchmark';
      };
    }
  | { ok: false; error: string } {
  const skillId = attached.skillId.trim();
  const version = attached.version.trim();
  const targetAgent = attached.targetAgent.trim();
  if (!SKILL_ID.test(skillId) || !VERSION.test(version) || !AGENT_ID.test(targetAgent)) {
    return { ok: false, error: 'training_handoff_invalid' };
  }
  const message = `skill ${skillId}`;
  return {
    ok: true,
    body: { content: message, message, skillId, version, targetAgent, handoff: 'benchmark' },
  };
}

export function replyText(result: unknown): string {
  if (typeof result === 'string') return result.trim();
  if (!result || typeof result !== 'object') return '';
  const row = result as Record<string, unknown>;
  const output = row.output;
  if (typeof output === 'string') return output.trim();
  if (output && typeof output === 'object') {
    const inner = output as Record<string, unknown>;
    if (typeof inner.reply === 'string' && inner.reply.trim()) return inner.reply.trim();
    if (typeof inner.message === 'string' && inner.message.trim()) return inner.message.trim();
  }
  if (typeof row.reply === 'string' && row.reply.trim()) return row.reply.trim();
  if (typeof row.message === 'string' && row.message.trim()) return row.message.trim();
  return '';
}

const REGISTERED = /I registered ([a-z0-9]+(?:-[a-z0-9]+)*)@([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?) and attached it to ([a-z0-9][a-z0-9-]*)/i;
const REUSED = /I attached ([a-z0-9]+(?:-[a-z0-9]+)*)@([0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?) to ([a-z0-9][a-z0-9-]*)/i;
const PROPOSAL = /([a-z0-9][a-z0-9.-]*) is not a registered system\. I recorded a proposal for admin review/i;

export function attachedSkill(text: string): AttachedSkill | null {
  const registered = REGISTERED.exec(text);
  if (registered) return { skillId: registered[1], version: registered[2], targetAgent: registered[3] };
  const reused = REUSED.exec(text);
  if (reused) return { skillId: reused[1], version: reused[2], targetAgent: reused[3] };
  return null;
}

export function systemProposal(text: string): SystemProposal | null {
  const match = PROPOSAL.exec(text);
  if (!match) return null;
  return { host: match[1], href: SYSTEMS_APPROVAL_HREF };
}

export function adoptionVisible(adopted: readonly Pick<AgentAdoptedSkill, 'id' | 'version'>[], skillId: string, version: string): boolean {
  return adopted.some((s) => s.id === skillId && s.version === version);
}

function joined(replies: readonly string[]): string {
  return replies.join('\n');
}

export function presentBuild(input: { running: boolean; replies: readonly string[]; runError?: string | null }): BuildPresentation {
  const text = joined(input.replies);
  const attached = attachedSkill(text);
  const proposal = systemProposal(text);
  const searched = /catalog already has|could not search the catalog|search the catalog/i.test(text) || Boolean(attached) || /Validation still failed|could not draft|did not register/i.test(text);
  const authored = Boolean(attached) || /Validation still failed|could not draft|I registered /i.test(text);
  const validated = Boolean(attached) || /Validation still failed|did not register or attach|I registered /i.test(text);
  const order: BuildPhaseId[] = ['searching', 'authoring', 'validating', 'attached'];
  const done: Record<string, boolean> = {
    searching: searched || authored,
    authoring: authored,
    validating: validated,
    attached: Boolean(attached),
  };
  let active: BuildPhaseId | null = null;
  if (input.running && !attached) {
    active = order.find((id) => !done[id]) ?? 'searching';
    if (!searched && !authored) active = 'searching';
  }
  const phases: PhaseView[] = BUILD_PHASES.map((phase) => {
    if (phase.id === 'proposal') {
      return { ...phase, state: proposal ? 'attention' : 'waiting' };
    }
    if (done[phase.id]) return { ...phase, state: 'done' };
    if (phase.id === active) return { ...phase, state: 'active' };
    return { ...phase, state: 'waiting' };
  });
  const validationFailed = /Validation still failed|did not register or attach|attaching it to .+ was refused/i.test(text);
  const explained = Boolean(proposal) || validationFailed || Boolean(attached);
  const error = explained ? (validationFailed ? 'Skill Builder did not finish attaching a skill. The note above is the reason.' : null) : input.runError?.trim() || null;
  return { phases, attached, proposal, error };
}
