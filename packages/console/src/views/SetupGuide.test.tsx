// E5-S8: what the guide draws for each state of the model step.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { GuideSteps } from './SetupGuide.js';
import { SetupTour } from './FirstSignInTour.js';
import { ADMITTED_AGENT_ID } from '../api/client.js';
import { builderOffers, modelStepState, staffAttention } from './setup-guide-model.js';

const NOW = new Date('2026-12-15T12:00:00.000Z');
const render = (probe: { at: string; ok: boolean } | null) =>
  renderToStaticMarkup(<GuideSteps state={modelStepState({ defaultModel: 'm', probe: probe && { model: 'm', code: 200, ...probe }, now: NOW })} />);

describe('E5-S8 SetupGuide', () => {
  it('first step is Set up a model, and the next step is locked with no probe', () => {
    const html = render(null);
    assert.match(html, /1\.<\/span><span>Add models/);
    assert.match(html, /data-step="manager-model" data-locked="true"/);
  });
  it('a recent success unlocks the next step', () => {
    const html = render({ at: '2026-12-14T12:00:00.000Z', ok: true });
    assert.match(html, /data-step="manager-model" data-locked="false"/);
    assert.match(html, /Passed/);
  });
  it('an old success shows Stale and does not lock', () => {
    const html = render({ at: '2026-12-01T12:00:00.000Z', ok: true });
    assert.match(html, /Stale/);
    assert.match(html, /data-step="manager-model" data-locked="false"/);
  });
});

describe('E5-S10 SetupGuide steps 2 and 3', () => {
  const passedState = modelStepState({ defaultModel: 'm', probe: { model: 'm', code: 200, at: '2026-12-14T12:00:00.000Z', ok: true }, now: NOW });
  const draw = (extra: Record<string, unknown>) => renderToStaticMarkup(<GuideSteps state={passedState} onAdmit={() => {}} {...extra} />);

  it('AC1: the admit step offers one button, and locked steps after it stay locked until the deploy is done', () => {
    const html = draw({});
    assert.match(html, /Admit and deploy the Factory Manager/);
    assert.match(html, /data-step="agent-builder" data-locked="true"/);
    assert.match(html, /data-step="hand-off" data-locked="true"/);
  });
  it('offers Chuck Finley admission even before a model test passes', () => {
    const html = renderToStaticMarkup(<GuideSteps state={modelStepState({ defaultModel: null, probe: null, now: NOW })} onAdmitFinley={() => {}} />);
    assert.match(html, /data-testid="finley-panel"/);
    assert.match(html, /Admit and deploy Chuck Finley/);
    assert.match(html, /does not need a model/);
    assert.doesNotMatch(html, /No models are set up yet/);
    assert.doesNotMatch(html, /data-testid="chuck-handoff-panel"/);
  });
  it('GAP-409: after Chuck is deployed, the guide hands budgets, budget approvers, and roles to him', () => {
    const html = draw({
      admit: { phase: 'done' },
      finleyAdmitted: true,
      builderLinks: { onOpenAgent: () => {} },
    });
    assert.match(html, /data-testid="chuck-handoff-panel"/);
    assert.match(html, /budgets, budget approvers, and roles/);
    assert.match(html, /Please hand me to Chuck Finley for budgets, budget approvers, and roles/);
    assert.match(html, /Chat with Chuck Finley/);
    assert.doesNotMatch(html, /Personal Trainer/);
  });
  it('GAP-399: house-staff buttons admit and deploy, and PENDING_DEPLOY is not treated as ready', () => {
    const html = draw({
      admit: { phase: 'done' },
      onAdmitBuilder: () => {},
      onAdmitSkillBuilder: () => {},
      builders: builderOffers([{ id: 'agent-builder', state: 'PENDING_DEPLOY' }]),
    });
    assert.match(html, /Admit and deploy the Agent Builder/);
    assert.match(html, /Admit and deploy the Skill Builder/);
    assert.match(html, /data-builder="agent-builder" data-admitted="false"/);
    assert.match(html, /Not ready to start yet/);
    const deploying = draw({
      admit: { phase: 'done' },
      builderAdmit: { phase: 'deploying', state: 'DEPLOYING', elapsedMs: 12000 },
      onAdmitBuilder: () => {},
    });
    assert.match(deploying, /data-testid="agent-builder-admit-deploy-progress"/);
    assert.match(deploying, /DEPLOYING/);
    assert.doesNotMatch(deploying, /Admit and deploy the Agent Builder/);
  });
  it('shows progress while deploying, not a bare spinner', () => {
    const html = draw({ admit: { phase: 'deploying', state: 'DEPLOYING', elapsedMs: 42000 } });
    assert.match(html, /a few minutes/);
    assert.match(html, /DEPLOYING/);
    assert.match(html, /42s/);
    assert.doesNotMatch(html, /Admit and deploy the Factory Manager/);
  });
  it('shows the real deploy error, a next step and a retry button', () => {
    const html = draw({ admit: { phase: 'failed', message: 'connect ETIMEDOUT: the iam service at example.com is unreachable (deploy_failed)', next: 'Check the network, then press Try again.' } });
    assert.match(html, /ETIMEDOUT/);
    assert.match(html, /Next: Check the network/);
    assert.match(html, /Try again/);
  });
  it('AC2/AC3: after the deploy, offers both builders and a Chat action, with no developer issue copy', () => {
    const html = draw({ admit: { phase: 'done' }, builders: builderOffers(['skill-builder']), builderLinks: { onOpenAgents: () => {}, onOpenAgent: () => {} } });
    assert.match(html, /data-builder="agent-builder" data-admitted="false"/);
    assert.match(html, /data-builder="skill-builder" data-admitted="true"/);
    assert.match(html, /Chat with Skill Builder/);
    assert.doesNotMatch(html, /#974|not built yet|What exists today|asleep until someone talks|Conversation tab/);
    // GAP-437: the guide points to Add an agent on the Agents page, never the code screen.
    assert.match(html, /Add an agent<\/button> on the Agents page/);
    assert.doesNotMatch(html, /register from code/);
  });
  it('hands over to Chat with a suggested first question', () => {
    const html = draw({ admit: { phase: 'done' }, onOpenConversation: () => {} });
    assert.match(html, /Chat with Factory Manager/);
    assert.match(html, /What can you help me do in this factory\?/);
    assert.doesNotMatch(html, /Conversation tab/);
  });
  it('AC4: with chat blocked the first question is marked blocked with its cause, and the handoff still shows', () => {
    const html = draw({ admit: { phase: 'done' }, chatBlockedCause: 'the reply route is not reachable from the runtime' });
    assert.match(html, /data-step="hand-off" data-locked="false" data-blocked="true"/);
    assert.match(html, /Blocked/);
    assert.match(html, /reply route is not reachable/);
    assert.match(html, /data-testid="handoff-panel"/);
  });
});

describe('ORDER: the guide lists the steps in the shared order and shows done and left', () => {
  const passedState = modelStepState({ defaultModel: 'm', probe: { model: 'm', code: 200, at: '2026-12-14T12:00:00.000Z', ok: true }, now: NOW });
  it('draws the six steps in order, with channels before linking', () => {
    const html = renderToStaticMarkup(<GuideSteps state={passedState} />);
    const at = (id: string) => html.indexOf(`data-step="${id}"`);
    const required = ['models', 'manager-model', 'agent-builder', 'hand-off'];
    assert.deepEqual([...required].sort((a, b) => at(a) - at(b)), required);
    assert.ok(at('hand-off') < at('channels') && at('channels') < at('link-ids'));
    assert.ok(['models', 'manager-model', 'agent-builder', 'channels', 'link-ids', 'hand-off'].every((id) => at(id) > 0));
  });
  it('shows a Done badge on finished steps and a summary of what is left', () => {
    const html = renderToStaticMarkup(<GuideSteps state={passedState} done={{ models: true, 'manager-model': true }} />);
    assert.equal((html.match(/data-testid="step-done"/g) ?? []).length, 2);
    assert.match(html, /Step 3 of 4. Next: Add the Agent Builder./);
    assert.match(html, /data-step="models"[^>]*data-collapsed="true"/);
    assert.match(html, /data-step="manager-model"[^>]*data-collapsed="true"/);
    assert.match(html, /data-step="agent-builder"[^>]*data-active="true"/);
    assert.match(html, /data-testid="step-details"/);
    assert.doesNotMatch(html, /Admit and deploy the Factory Manager/);
  });
  it('R1-F3: linking is not gated on a channel, and the channel step links to the Channels screen', () => {
    const html = renderToStaticMarkup(<GuideSteps state={passedState} admit={{ phase: 'done' }} builderLinks={{ onOpenChannels: () => {} }} />);
    assert.match(html, /data-step="link-ids" data-locked="false"/);
    assert.doesNotMatch(html, /nothing to link to/);
    assert.match(html, /Set up chat apps/);
    assert.doesNotMatch(html, /separate story/);
  });
  it('GAP-408: channel steps are marked optional, and the Channels screen is still offered', () => {
    const html = renderToStaticMarkup(<GuideSteps state={passedState} admit={{ phase: 'done' }} builderLinks={{ onOpenChannels: () => {} }} done={{ models: true, 'manager-model': true, 'agent-builder': true, 'hand-off': true }} />);
    assert.match(html, /data-step="channels"/);
    assert.match(html, /data-step="link-ids"/);
    assert.equal((html.match(/data-testid="step-optional"/g) ?? []).length, 2);
    assert.match(html, /Optional/);
    assert.match(html, /Chat in the console is enough/);
    assert.match(html, /Set up chat apps/);
    assert.match(html, /4 of 4 required steps complete/);
    assert.match(html, /data-testid="optional-steps"/);
  });
});

describe('#1332 SetupGuide shows house-staff health', () => {
  const okState = modelStepState({ defaultModel: 'm', probe: { model: 'm', code: 200, at: NOW.toISOString(), ok: true }, now: NOW });
  const allDone = { models: true, 'manager-model': true, 'agent-builder': true, 'hand-off': true };
  const fleet = [
    { id: ADMITTED_AGENT_ID, state: 'PAUSED', pausedBy: 'watchdog' as const },
    { id: 'agent-builder', state: 'ERROR' },
    { id: 'skill-builder', state: 'ERROR' },
  ];
  it('does not say all steps are done while builders are in ERROR, and points to Triage', () => {
    let opened = 0;
    const html = renderToStaticMarkup(
      <GuideSteps state={okState} admit={{ phase: 'done' }} done={allDone} builders={builderOffers(fleet)} attention={staffAttention(fleet)} onOpenTriage={() => opened++} />,
    );
    assert.doesNotMatch(html, /4 of 4 required steps complete/);
    assert.match(html, /Setup needs attention/);
    assert.match(html, /data-attention="true"/);
    assert.match(html, /data-testid="staff-attention"/);
    assert.match(html, /Factory Manager \(quarantined\), Agent Builder \(ERROR\) and Skill Builder \(ERROR\) are not healthy/);
    assert.match(html, /data-testid="open-triage"/);
    assert.equal((html.match(/data-testid="builder-attention"/g) ?? []).length, 2, 'step 6 says why each builder cannot start');
    assert.match(html, /In ERROR, so it cannot start/);
    assert.doesNotMatch(html, /Not ready to start yet/);
  });
  it('a pause an operator chose is not attention-worthy', () => {
    const held = [{ id: ADMITTED_AGENT_ID, state: 'PAUSED', pausedBy: 'operator' as const }, { id: 'agent-builder', state: 'ISOLATED' }];
    assert.deepEqual(staffAttention(held), []);
    const html = renderToStaticMarkup(<GuideSteps state={okState} admit={{ phase: 'done' }} done={allDone} builders={builderOffers(held)} attention={staffAttention(held)} />);
    assert.doesNotMatch(html, /staff-attention/);
  });
  it('healthy house staff keep the plain done summary and no attention banner', () => {
    const healthy = fleet.map((a) => ({ ...a, state: 'SLEEPING' }));
    const html = renderToStaticMarkup(<GuideSteps state={okState} admit={{ phase: 'done' }} done={allDone} builders={builderOffers(healthy)} attention={staffAttention(healthy)} />);
    assert.match(html, /4 of 4 required steps complete/);
    assert.doesNotMatch(html, /staff-attention/);
  });
  it('the setup tour announces attention instead of a finished factory', () => {
    const html = renderToStaticMarkup(<SetupTour done={allDone} attention={staffAttention(fleet)} reducedMotion initialIndex={99} />);
    assert.match(html, /Your factory needs attention/);
    assert.doesNotMatch(html, /Your factory is set up/);
    assert.match(html, /Setup needs attention/);
    assert.doesNotMatch(html, /4 of 4 required steps complete/);
  });
});

describe('#1332 SetupGuide when the fleet read failed', () => {
  const okState = modelStepState({ defaultModel: 'm', probe: { model: 'm', code: 200, at: NOW.toISOString(), ok: true }, now: NOW });
  const allDone = { models: true, 'manager-model': true, 'agent-builder': true, 'hand-off': true };
  it('says staff health is unknown instead of "4 of 4 required steps complete"', () => {
    const html = renderToStaticMarkup(<GuideSteps state={okState} admit={{ phase: 'done' }} done={allDone} attention={[]} staffHealthUnknown onOpenTriage={() => {}} />);
    assert.doesNotMatch(html, /4 of 4 required steps complete/);
    assert.match(html, /Staff health unknown\. The fleet could not be loaded/);
    assert.match(html, /data-kind="unknown"/);
    assert.match(html, /data-testid="open-triage"/);
  });
  it('the setup tour does not announce a finished factory either', () => {
    const html = renderToStaticMarkup(<SetupTour done={allDone} attention={[]} staffHealthUnknown reducedMotion initialIndex={99} />);
    assert.match(html, /Your factory may need attention/);
    assert.doesNotMatch(html, /Your factory is set up/);
    assert.doesNotMatch(html, /4 of 4 required steps complete/);
  });
});

describe('#1346 completed steps expand from Details', () => {
  it('a collapsed done step hides its actions until Details is pressed', async () => {
    const { JSDOM } = await import('jsdom');
    const { createRoot } = await import('react-dom/client');
    const { act } = await import('react');
    const dom = new JSDOM('<!doctype html><div id="r"></div>', { pretendToBeVisual: true });
    const g = globalThis as Record<string, unknown>;
    const saved = { window: g.window, document: g.document };
    g.window = dom.window;
    g.document = dom.window.document;
    (g as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    try {
      const root = createRoot(dom.window.document.getElementById('r')!);
      const passedState = modelStepState({ defaultModel: 'm', probe: { model: 'm', code: 200, at: '2026-12-14T12:00:00.000Z', ok: true }, now: NOW });
      await act(async () => root.render(<GuideSteps state={passedState} done={{ models: true, 'manager-model': true }} onAdmit={() => {}} />));
      const manager = () => dom.window.document.querySelector('[data-step="manager-model"]');
      assert.equal(manager()?.getAttribute('data-collapsed'), 'true');
      assert.equal(dom.window.document.body.textContent?.includes('Admit and deploy the Factory Manager'), false);
      const details = manager()?.querySelector('[data-testid="step-details"]') as HTMLButtonElement;
      await act(async () => details.click());
      assert.equal(manager()?.getAttribute('data-collapsed'), null);
      assert.equal(dom.window.document.body.textContent?.includes('Admit and deploy the Factory Manager'), true);
      await act(async () => root.unmount());
    } finally {
      g.window = saved.window;
      g.document = saved.document;
    }
  });
});
