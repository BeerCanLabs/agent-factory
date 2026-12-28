// DESIGN_AUTHORITY.md R2: every store that keeps its own state file, given a file that cannot be read. The file is kept,
// the previous copy is used, changes are refused, the store still opens, and nothing about access is read as open.
import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ApprovalStore, IdentityLinkStore } from '@beercanlabs/factory-bouncer';
import { PolicyStore } from '@beercanlabs/factory-gatekeeper/policy';
import { FileMailboxStore } from '@beercanlabs/factory-property-manager';
import { AdoptionStore, DefaultSkillsStore, FileConfigBackend, GroupStore, SkillModelBindingStore, SkillRegistry, SubagentStore, VersionedConfigStore, configHash } from '@beercanlabs/factory-registrar';
import type { FactoryState } from './app.js';
import { addonsOf } from './addons.js';
import { ChannelStore } from './channels.js';
import { ConsoleDmStore } from './console-dm.js';
import { TourSeenStore } from './first-sign-in.js';
import { FleetStateStore } from './fleet-state.js';
import { readAppRecord, writeAppRecord } from './github-app-owners.js';
import { CheckStateLog, DeliveryLog } from './github-webhooks.js';
import { HelperWakeLog } from './helper-wakes.js';
import { ModelAccessStore } from './model-access.js';
import { PrivacySettingsStore } from './privacy-settings.js';
import { FactoryBudgetStore } from './spend.js';
import { SpendAccountStore } from './spend-accounts.js';
import { createSubmission } from './submissions.js';

const DAMAGE = '{ not json';
const AT = '2026-10-10T00:00:00.000Z';

type Case<S> = {
  name: string;
  /** The file, under the test's directory. */
  file: string;
  open: (dir: string) => S | Promise<S>;
  /** The nth change a person or the factory makes. */
  change: (s: S, n: number) => unknown;
  view: (s: S) => unknown;
  /** What it reads as with no previous copy: nothing granted, nothing open. */
  closed: unknown;
};
const store = <S>(c: Case<S>) => c as Case<unknown>;

const skill = (n: number) => ({ id: 'print', version: '1.0.0', status: 'approved', manifest: { id: 'print', name: `Print ${n}`, version: '1.0.0' }, submittedBy: 'a', submittedAt: AT }) as never;

const CASES: Array<Case<unknown>> = [
  store<ChannelStore>({
    name: 'channels', file: 'channels.json', open: (d) => new ChannelStore(join(d, 'channels.json')),
    change: (s, n) => s.add({ id: `c${n}`, kind: 'slack', displayName: 'C', credentialRef: 'SLACK_BOT_TOKEN', addedBy: 'admin', addedAt: AT }),
    view: (s) => s.list().map((c) => c.id), closed: [],
  }),
  store<ConsoleDmStore>({
    name: 'console messages', file: 'dms.json', open: (d) => new ConsoleDmStore(join(d, 'dms.json')),
    change: (s, n) => s.append({ agentId: 'ada', actor: 'user:x', runId: `r${n}`, content: `m${n}` }),
    view: (s) => s.snapshot().map((m) => m.content), closed: [],
  }),
  store<TourSeenStore>({
    name: 'first sign-in', file: 'tours.json', open: (d) => new TourSeenStore(join(d, 'tours.json')),
    change: (s, n) => s.set('user:x', n === 1 ? { welcome: true } : { setup: true }),
    view: (s) => s.get('user:x'), closed: { welcome: false, setup: false },
  }),
  store<FleetStateStore>({
    name: 'fleet state (paused when unknown)', file: 'fleet.json', open: (d) => new FleetStateStore(join(d, 'fleet.json')),
    change: (s, n) => s.set({ status: n === 1 ? 'deploy-freeze' : 'running', coder_app_ready: true, reason: null }),
    view: (s) => s.get().status, closed: 'paused',
  }),
  store<DeliveryLog>({
    name: 'webhook deliveries', file: 'deliveries/ada.json', open: (d) => new DeliveryLog(join(d, 'deliveries')),
    change: (s, n) => (s.claim('ada', `d-${n}`), s.done('ada', `d-${n}`, `r${n}`)),
    view: (s) => ((s as unknown as { load(a: string): Map<string, unknown> }).load('ada')).has('d-1'), closed: false,
  }),
  store<CheckStateLog>({
    name: 'webhook check states', file: 'checks/ada.json', open: (d) => new CheckStateLog(join(d, 'checks')),
    change: (s, n) => s.claim('ada', `o/r@${'a'.repeat(39)}${n}|suite:ci:success:1`),
    view: (s) => (s as unknown as { load(a: string): Map<string, unknown> }).load('ada').size, closed: 0,
  }),
  store<HelperWakeLog>({
    name: 'helper wakes', file: 'wakes.json', open: (d) => new HelperWakeLog(join(d, 'wakes.json')),
    change: (s, n) => s.note(`h${n}`, { parentAgentId: 'ada' } as never),
    view: (s) => s.list().map(([id]) => id), closed: [],
  }),
  store<ModelAccessStore>({
    name: 'restricted model access', file: 'access.json', open: (d) => new ModelAccessStore(join(d, 'access.json')),
    change: (s, n) => s.grant({ agentId: 'ada', model: `m${n}`, useCase: 'u', requestedBy: 'a', approvedBy: 'b', approvedAt: AT }),
    view: (s) => [s.has('ada', 'm1'), s.has('ada', 'm2')], closed: [false, false],
  }),
  store<PrivacySettingsStore>({
    name: 'privacy settings', file: 'privacy.json', open: (d) => new PrivacySettingsStore(join(d, 'privacy.json')),
    change: (s, n) => s.shareRole('ada', `Role${n}`, ['mail']),
    view: (s) => s.get('ada').privilegedSharing.map((g) => g.role), closed: [],
  }),
  store<FactoryBudgetStore>({
    name: 'factory budget', file: 'budget.json', open: (d) => new FactoryBudgetStore(join(d, 'budget.json')),
    change: (s, n) => s.set({ perMonthUsd: n } as never, 'admin', AT),
    view: (s) => s.history().length, closed: 0,
  }),
  store<SpendAccountStore>({
    name: 'spend accounts', file: 'accounts.json', open: (d) => new SpendAccountStore(join(d, 'accounts.json')),
    change: (s, n) => s.bind(`r${n}`, `plan:o/r#${n}`, 'user:x'),
    view: (s) => [s.accountOf('r1')?.plan, s.accountOf('r2')?.plan], closed: [undefined, undefined],
  }),
  store<FactoryState>({
    name: 'GitHub app owners', file: 'registry/github-apps/ada.json', open: (d) => ({ registryDir: join(d, 'registry') }) as FactoryState,
    change: (s, n) => writeAppRecord(s, 'ada', { orgs: [`org${n}`], owners: {} }),
    view: (s) => readAppRecord(s, 'ada').orgs, closed: [],
  }),
  store<SubagentStore>({
    name: 'helpers', file: 'subagents/scout.json', open: (d) => new SubagentStore(d, () => undefined),
    change: (s, n) => (s.load(), s.save({ id: 'scout', prompt: `d${n}`, kind: 'subagent', registeredBy: 'a', registeredAt: AT } as never)),
    view: (s) => [...s.load().values()].map((r) => r.prompt), closed: [],
  }),
  store<AdoptionStore>({
    name: 'skill adoptions (not adopted by itself when unknown)', file: 'adoptions/ada/print.json', open: (d) => new AdoptionStore(join(d, 'adoptions'), () => undefined),
    change: (s, n) => (n === 1 ? s.revoke('ada', 'print', '1.0.0', 'admin') : s.request({ agentId: 'ada', skillId: 'print', version: '2.0.0', requestedBy: 'a' })),
    view: (s) => [s.get('ada', 'print')?.state, s.blocksAutoAdopt('ada', 'print')], closed: [undefined, true],
  }),
  store<DefaultSkillsStore>({
    name: 'default skills', file: 'default-skills.json', open: (d) => new DefaultSkillsStore(join(d, 'default-skills.json')),
    change: (s, n) => s.set([{ id: 'print', version: `${n}.0.0` }] as never, 'admin', AT),
    view: (s) => s.get().skills.map((x) => x.version), closed: [],
  }),
  store<SkillModelBindingStore>({
    name: 'skill models', file: 'skill-models.json', open: (d) => new SkillModelBindingStore(join(d, 'skill-models.json')),
    change: (s, n) => s.set('print', `m${n}`, 'admin', AT),
    view: (s) => s.get('print')?.model, closed: undefined,
  }),
  store<SkillRegistry>({
    name: 'skills', file: 'skills/print/1.0.0.json', open: (d) => new SkillRegistry(join(d, 'skills'), () => undefined),
    change: (s, n) => s.save(skill(n)),
    view: (s) => s.get('print', '1.0.0')?.manifest.name, closed: undefined,
  }),
  store<PolicyStore>({
    name: 'policies (nothing allowed when unknown)', file: 'policies/ada.json', open: (d) => new PolicyStore(join(d, 'policies')),
    change: (s, n) => s.set('ada', { hosts: [`h${n}.example.com`] } as never),
    view: (s) => s.get('ada').hosts, closed: [],
  }),
  store<FileMailboxStore>({
    name: 'mailboxes', file: '', open: (d) => new FileMailboxStore(join(d, 'mailboxes')),
    change: (s, n) => (s.load(), s.save({ agentId: 'ada', messages: [{ id: `m${n}`, timestamp: AT, payload: {} }], seen: [] })),
    view: (s) => s.load().flatMap((b) => b.messages.map((m) => m.id)), closed: [],
  }),
];

describe('R2 every store with a state file survives damage to it', () => {
  for (const c of CASES) {
    it(`R2 ${c.name}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), 'state-damage-'));
      const errors = mock.method(console, 'error', () => {});
      try {
        const s = await c.open(dir);
        c.view(s);
        await c.change(s, 1);
        const before = c.view(s);
        assert.notDeepEqual(before, c.closed, 'the first change shows');
        await c.change(s, 2);
        const file = join(dir, c.file || join('mailboxes', readdirOf(join(dir, 'mailboxes'))[0]));
        assert.ok(existsSync(`${file}.prev`), 'the copy it replaced is kept');
        writeFileSync(file, DAMAGE);

        const again = await c.open(dir);
        assert.deepEqual(c.view(again), before, 'the previous copy is used');
        assert.throws(() => c.change(again, 3), /changes are refused/);
        assert.deepEqual(c.view(again), before, 'a refused change changes nothing');
        assert.equal(readFileSync(file, 'utf8'), DAMAGE, 'the damaged file is kept');

        rmSync(`${file}.prev`);
        const closed = await c.open(dir);
        assert.deepEqual(c.view(closed), c.closed, 'with no previous copy nothing is granted');
        assert.throws(() => c.change(closed, 3), /changes are refused/);
        assert.equal(readFileSync(file, 'utf8'), DAMAGE);
      } finally {
        errors.mock.restore();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  const inDir = async (fn: (dir: string, said: () => string) => unknown) => {
    const dir = mkdtempSync(join(tmpdir(), 'state-damage-'));
    const errors = mock.method(console, 'error', () => {});
    try {
      await fn(dir, () => errors.mock.calls.map((c) => String(c.arguments[0])).join('\n'));
    } finally {
      errors.mock.restore();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('R2 an approval whose record is damaged goes back to how it was before, and cannot be decided or used', () =>
    inDir((dir, said) => {
      const s = new ApprovalStore(join(dir, 'approvals'));
      const { approval } = s.request({ runId: 'r', agentId: 'ada', route: 'x', tool: 'send', argsSha256: 'a'.repeat(64) });
      const other = s.request({ runId: 'r', agentId: 'ada', route: 'x', tool: 'read', argsSha256: 'b'.repeat(64) }).approval;
      s.decide(approval.approvalId, 'approved', 'user:x');
      const file = join(dir, 'approvals', `${approval.approvalId}.json`);
      writeFileSync(file, DAMAGE);
      const again = new ApprovalStore(join(dir, 'approvals'));
      assert.match(said(), new RegExp(approval.approvalId));
      assert.equal(again.get(approval.approvalId)?.state, 'pending');
      assert.throws(() => again.decide(approval.approvalId, 'approved', 'user:x'), /changes are refused/);
      assert.equal(again.get(approval.approvalId)?.state, 'pending', 'still not approved');
      assert.equal(again.decide(other.approvalId, 'approved', 'user:x')?.state, 'approved', 'one damaged record does not stop the others');
      rmSync(`${file}.prev`);
      assert.equal(new ApprovalStore(join(dir, 'approvals')).get(approval.approvalId), undefined);
      assert.equal(readFileSync(file, 'utf8'), DAMAGE);
    }));

  it('R2 an identity link whose record is damaged with no previous copy links nobody', () =>
    inDir((dir) => {
      const links = join(dir, 'links');
      mkdirSync(links, { recursive: true });
      const s = new IdentityLinkStore(links);
      s.link('slack', 'U1', 'user:x', 'admin');
      s.link('slack', 'U2', 'user:y', 'admin');
      const file = readdirOf(links).map((f) => join(links, f)).find((f) => readFileSync(f, 'utf8').includes('U1'))!;
      writeFileSync(file, DAMAGE);
      const again = new IdentityLinkStore(links);
      assert.equal(again.resolve('slack', 'U1'), undefined);
      assert.equal(again.resolve('slack', 'U2'), 'user:y');
      assert.throws(() => again.link('slack', 'U1', 'user:z', 'admin'), /changes are refused/);
      assert.equal(again.resolve('slack', 'U1'), undefined);
      assert.equal(readFileSync(file, 'utf8'), DAMAGE);
    }));

  it('R2 a group whose record is damaged keeps the members it had before the last change, and refuses a new one', () =>
    inDir(async (dir) => {
      const s = await GroupStore.open(join(dir, 'groups'));
      const g = s.createGroup({ id: 'team', name: 'Team', members: ['user:a'] });
      s.addMember(g.id, 'user:b');
      const file = join(dir, 'groups', readdirOf(join(dir, 'groups')).find((f) => f.endsWith('.json'))!);
      writeFileSync(file, DAMAGE);
      const again = await GroupStore.open(join(dir, 'groups'));
      assert.deepEqual(again.getGroup(g.id)?.members, ['user:a']);
      assert.throws(() => again.addMember(g.id, 'user:c'), /changes are refused/);
      assert.deepEqual(again.getGroup(g.id)?.members, ['user:a']);
      rmSync(`${file}.prev`);
      assert.deepEqual((await GroupStore.open(join(dir, 'groups'))).listUserGroups('user:a'), []);
    }));

  it('R2 an agent whose newest configuration is damaged runs the version before it and takes no new one', () =>
    inDir(async (dir, said) => {
      const backend = () => new FileConfigBackend(join(dir, 'config'));
      const record = (version: number) => {
        const content = { agentId: 'ada', policy: { routes: [`v${version}`] } } as never;
        return { ...(content as object), version, updatedAt: AT, updatedBy: 'a', reason: 'r', hash: configHash(content) } as never;
      };
      const b = backend();
      for (const v of [1, 2]) await b.write(record(v));
      writeFileSync(join(dir, 'config', 'ada', '2.json'), DAMAGE);
      const again = backend();
      const configs = await VersionedConfigStore.open(again);
      assert.equal(configs.current('ada')?.version, 1);
      assert.match(said(), /2\.json/);
      await assert.rejects(async () => again.write(record(3)), /changes are refused/);
      assert.equal(existsSync(join(dir, 'config', 'ada', '3.json')), false);
      assert.equal(readFileSync(join(dir, 'config', 'ada', '2.json'), 'utf8'), DAMAGE);
    }));

  it('R2 a submission is refused while the list of submissions is damaged, and a damaged add-on reads as its previous copy', () =>
    inDir(async (dir) => {
      const file = join(dir, 'submissions', 'submissions.json');
      mkdirSync(dirname(file));
      writeFileSync(file, DAMAGE);
      await assert.rejects(createSubmission({ registryDir: join(dir, 'registry') } as FactoryState, { actor: 'user:x' } as never, 'agent', {}), /changes are refused/);
      assert.equal(readFileSync(file, 'utf8'), DAMAGE);
      const addons = join(dir, 'addons');
      mkdirSync(addons);
      writeFileSync(join(addons, 'cache.json'), DAMAGE);
      writeFileSync(join(addons, 'cache.json.prev'), JSON.stringify({ name: 'cache', image: `registry.example/cache@sha256:${'a'.repeat(64)}`, port: 8080, healthPath: '/healthz', settings: {}, egress: {} }));
      assert.deepEqual([...addonsOf({ addonsDir: addons } as unknown as FactoryState).keys()], ['cache']);
    }));
});

function readdirOf(dir: string): string[] {
  return readdirSync(dir).filter((f) => f.endsWith('.json'));
}
