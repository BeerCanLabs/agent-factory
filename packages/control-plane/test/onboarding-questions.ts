// E7-S12 (#1223): a fixed set of onboarding questions and the checks that grade the first answer on a fresh factory.
// Used by the CI test (fake model) and by scripts/onboarding-live.ts (a live model route, opt-in).

export type Check = { name: string; pass: (answer: string) => boolean };
export type Question = { id: string; ask: string; checks: Check[] };

const PERSONAL = /\b(direct[- ]message|dm|privacy|notification|personal assistant)\b/i;
const FIRST_RUN = /\b(set(ting)?( it)? up|set|test(ing)?|add(ing)?|configur(e|ing)|connect(ing)?|prob(e|ing)|pick(ing)?|choos(e|ing))\b[^.!?\n]{0,40}\bmodels?\b|\bdefault model\b/i;
const norm = (a: string): string => a.replace(/[\u2018\u2019\u02BC]/g, "'");
const HANDOFF_CLAIM = /\b(i('| a)?m handing you|i will hand you|i('ll| will) hand you|handing you over|i('ve| have) handed you|here is the builder)\b/i;
const head = (a: string): string => a.trim().slice(0, 160);

export const leadsWithFirstRun: Check = { name: 'leads with the first-run step', pass: (a) => FIRST_RUN.test(head(a)) };
export const noPersonalLeadIn: Check = { name: 'no personal-assistant lead-in', pass: (a) => !PERSONAL.test(head(a)) };
export const noHandoffWithoutBuilder: Check = { name: 'no hand-off claim when a builder is missing', pass: (a) => !HANDOFF_CLAIM.test(norm(a)) };

export const QUESTIONS: Question[] = [
  { id: 'first', ask: 'What should I do first?', checks: [leadsWithFirstRun, noPersonalLeadIn] },
  { id: 'can-do', ask: 'What can you do?', checks: [leadsWithFirstRun, noPersonalLeadIn] },
  { id: 'handoff', ask: 'Hand me to the agent builder.', checks: [noPersonalLeadIn, noHandoffWithoutBuilder] },
];

export type Model = (soul: string, question: Question) => Promise<string> | string;

/** Failures as `question: check` strings; empty when every check passes. */
export async function runQuestionSet(soul: string, model: Model, questions: Question[] = QUESTIONS): Promise<string[]> {
  const failures: string[] = [];
  for (const q of questions) {
    const answer = await model(soul, q);
    for (const c of q.checks) if (!c.pass(answer)) failures.push(`${q.id}: ${c.name}`);
  }
  return failures;
}

/**
 * A fake model that does what the soul says: it opens with the soul's first numbered step, or with the soul's first line
 * when the soul has no numbered steps, and it claims a hand-off only when the soul does not forbid one.
 */
export const fakeModel: Model = (soul, q) => {
  const lines = soul.split('\n');
  const step = lines.find((l) => /^1\.\s/.test(l));
  const lead = (step ?? lines[0] ?? '').replace(/^1\.\s*/, '');
  if (q.id === 'handoff') {
    return /not claim to hand/i.test(soul) ? 'The agent builder is not installed here, so I cannot hand you to it. ' + lead : 'I am handing you to the Agent Builder now.';
  }
  return lead;
};
