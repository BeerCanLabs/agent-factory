// E7-S12 (#1223): opt-in. Runs the onboarding question set against a live model route with the shipped soul.
//   ONBOARDING_LIVE_URL=https://example.invalid/v1/chat/completions ONBOARDING_LIVE_KEY=... ONBOARDING_LIVE_MODEL=... \
//   npx tsx scripts/onboarding-live.ts
import { DEFAULT_SOUL } from '../packages/control-plane/src/factory-manager-admit.js';
import { runQuestionSet } from '../packages/control-plane/test/onboarding-questions.js';

const { ONBOARDING_LIVE_URL: url, ONBOARDING_LIVE_KEY: key, ONBOARDING_LIVE_MODEL: model } = process.env;
if (!url || !key || !model) {
  console.error('set ONBOARDING_LIVE_URL, ONBOARDING_LIVE_KEY and ONBOARDING_LIVE_MODEL (an OpenAI-compatible chat route)');
  process.exit(2);
}
const failures = await runQuestionSet(DEFAULT_SOUL, async (soul, q) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages: [{ role: 'system', content: soul }, { role: 'user', content: q.ask }] }),
  });
  if (!res.ok) throw new Error(`model route answered HTTP ${res.status}`);
  const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  return body.choices?.[0]?.message?.content ?? '';
});
console.log(failures.length ? `FAIL\n${failures.join('\n')}` : 'PASS');
process.exit(failures.length ? 1 : 0);
