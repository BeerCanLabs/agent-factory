import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import type net from 'node:net';
import { RunTokens } from '@beercanlabs/factory-auth';
import { matchSkillActionPath, type SkillActionHoldRule } from '@beercanlabs/factory-bouncer';
import { enforcesDeclaredActions } from './action-grants.js';
import { createGatekeeperEgress, type ControlClient, type RunContext } from './gatekeeper-egress.js';

const tokens = new RunTokens('declared-test-run-token-key-0123456789a');
const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));

/** The actions a shipped connector's skill declares. The manifests use one plain layout, so no YAML parser is needed. */
function actionsOf(connector: string): SkillActionHoldRule[] {
  const text = readFileSync(fileURLToPath(new URL(`../../../../connectors/${connector}/skill/skill.yaml`, import.meta.url)), 'utf8');
  return [...text.matchAll(/- id: (\S+)\n {4}route: (\S+)\n {4}method: (\S+)\n {4}path: (\S+)\n {4}hold: (true|false)/g)].map((m) => ({ actionId: m[1], route: m[2], method: m[3], path: m[4], hold: m[5] === 'true' }));
}

/** As the control plane sends them: without `hold`, which only `skillHolds` carries. */
const grantedOf = (connector: string) => actionsOf(connector).map(({ hold: _, ...a }) => a);

describe('E9 E11 what a skill declares limits its route (GAP-477)', { concurrency: false }, () => {
  const rows: Array<Record<string, any>> = [];
  let seen = 0;
  let ctx: RunContext;
  let token = '';
  let upstream: http.Server;
  const gks: http.Server[] = [];
  let recordOnly = 0;
  let enforcing = 0;
  let unset = 0;
  let seq = 0;
  const control: ControlClient = {
    async runContext(id) { return id === ctx.run.runId ? structuredClone(ctx) : null; },
    async requestApproval() { throw new Error('unused'); },
    async holdRequest() { return { approvalId: 'h', state: 'pending' }; },
    async consumeApproval() { return false; },
    async ledger(e) { rows.push(e); },
  };
  before(async () => {
    upstream = http.createServer((q, r) => {
      seen++;
      q.resume();
      r.end('{}');
    });
    const u = `http://127.0.0.1:${await listen(upstream)}`;
    const make = async (enforceDeclaredActions?: boolean) => {
      const gk = createGatekeeperEgress({ routes: ['microsoft-graph', 'google-gmail', 'plain'].map((id) => ({ id, kind: 'http' as const, upstream: u })), prices: {}, runTokens: tokens, control, providers: [], contextTtlMs: 0, enforceDeclaredActions });
      gks.push(gk);
      return listen(gk);
    };
    recordOnly = await make(false);
    enforcing = await make(true);
    unset = await make();
  });
  after(() => {
    for (const s of [...gks, upstream]) {
      s.closeAllConnections();
      s.close();
    }
  });
  beforeEach(async () => {
    rows.length = seen = 0;
    ctx = { run: { runId: `r${++seq}`, agentId: 'a', state: 'WORKING', live: true }, agentState: 'WORKING', policy: { routes: ['microsoft-graph', 'google-gmail', 'plain'] }, spend: { run: 0, day: 0, month: 0 } };
    token = await tokens.mint({ runId: ctx.run.runId, agentId: 'a' });
  });
  const send = (port: number, path: string, method = 'POST') =>
    new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path, method, headers: { 'x-factory-run-token': token, 'content-type': 'application/json' } }, (r) => {
        let text = '';
        r.on('data', (c) => (text += c));
        r.on('end', () => resolve({ status: r.statusCode ?? 0, text }));
      });
      req.on('error', reject);
      req.end(method === 'POST' ? '{}' : undefined);
    });

  it('d8.1 every way the Hotmail connector’s route sends mail is held, and drafts are not', async () => {
    const actions = actionsOf('hotmail');
    assert.ok(actions.length >= 10);
    ctx.skillHolds = actions.filter((a) => a.hold);
    const g = '/microsoft-graph';
    for (const p of [
      '/v1.0/me/sendMail', '/beta/me/sendMail', '/v1.0/users/x@example.com/sendMail', '/v1.0/me/microsoft.graph.sendMail', '/v1.0/me/SENDMAIL', '/v1.0/me/sendMail()',
      '/v1.0/me/messages/1/send', '/v1.0/me/messages/1/reply', '/v1.0/me/messages/1/replyAll', '/v1.0/me/messages/1/forward', "/v1.0/me/messages('1')/send", '/v1.0/me/messages/1/microsoft.graph.reply',
      '/beta/users/x/mailFolders/a/childFolders/b/messages/1/forward', '/v1.0/$batch', '/beta/$batch', '/v1.0/%24batch', '/v1.0/me/messages/1/./send', '/v1.0/me//messages/1/send',
    ]) assert.equal((await send(recordOnly, g + p)).status, 202, p);
    assert.equal(seen, 0);
    for (const p of ['/v1.0/me/messages', '/v1.0/me/messages/1/createReply', '/v1.0/me/messages/1/move']) assert.equal((await send(recordOnly, g + p)).status, 200, p);
  });
  it('d8.1 every way the Gmail connector’s route sends mail is held, and drafts are not', async () => {
    ctx.skillHolds = actionsOf('gmail').filter((a) => a.hold);
    for (const p of ['/gmail/v1/users/me/messages/send', '/gmail/v1/users/me/drafts/send', '/upload/gmail/v1/users/me/messages/send?uploadType=media', '/resumable/upload/gmail/v1/users/x/drafts/send', '/batch', '/batch/gmail/v1']) {
      assert.equal((await send(recordOnly, `/google-gmail${p}`)).status, 202, p);
    }
    assert.equal(seen, 0);
    assert.equal((await send(recordOnly, '/google-gmail/gmail/v1/users/me/drafts')).status, 200);
  });

  it('an undeclared write is recorded, without what could name a person, and still forwarded', async () => {
    ctx.grantedActions = grantedOf('hotmail');
    assert.equal((await send(recordOnly, '/microsoft-graph/v1.0/users/ann@example.com/events/AAMk123=?x=secret')).status, 200);
    const row = rows.find((r) => r.action === 'EGRESS_UNDECLARED_ACTION')!;
    assert.deepEqual([row.method, row.pathShape], ['POST', '/v1.0/{}/{}/{}/{}'], 'only words the skill itself declares');
    assert.ok(!JSON.stringify(rows).includes('ann@'));
    await send(recordOnly, '/microsoft-graph/v1.0/me/messages/alice/Smith/v12');
    assert.equal(rows.filter((r) => r.action === 'EGRESS_UNDECLARED_ACTION').at(-1)?.pathShape, '/v1.0/me/messages/{}/{}/{}', 'a plain name is not kept either');
  });
  it('once turned on, it is refused; declared writes, reads and routes without declarations are not', async () => {
    ctx.grantedActions = grantedOf('hotmail');
    const g = '/microsoft-graph/v1.0/me';
    for (const [p, m] of [[`${g}/events`, 'POST'], [`${g}/messages/1`, 'DELETE'], [`${g}/messages/1`, 'PATCH'], [`${g}/Messages`, 'POST'], [`${g}/messages/%zz`, 'POST']]) {
      const r = await send(enforcing, p, m);
      const body = JSON.parse(r.text);
      assert.deepEqual([r.status, body.error, body.action], [403, 'action_not_declared', `${m} ${p.replace('/microsoft-graph', '')}`]);
      assert.match(body.message, /skill\.yaml/, 'it says where the action must be declared');
    }
    assert.equal(seen, 0);
    assert.equal(rows.filter((r) => r.action === 'EGRESS_DENIED_ACTION_NOT_DECLARED').length, 5);
    assert.equal((await send(enforcing, `${g}/messages`)).status, 200);
    assert.equal((await send(enforcing, `${g}/anything`, 'GET')).status, 200);
    assert.equal((await send(enforcing, '/plain/x', 'DELETE')).status, 200);
    ctx.skillHolds = actionsOf('hotmail');
    assert.equal((await send(enforcing, `${g}/messages/1/send`)).status, 202, 'a held action is declared, and still held');
    assert.equal((await send(enforcing, `${g}/Messages/1/SEND`)).status, 202, 'in any letter case');
  });
  it('E11 is on when nothing is said, and only `false` turns it off', async () => {
    ctx.grantedActions = grantedOf('hotmail');
    assert.equal((await send(unset, '/microsoft-graph/v1.0/me/events?$filter=private')).status, 403);
    assert.ok(!JSON.stringify(rows).includes('private'));
    assert.deepEqual([undefined, '', 'true', 'flase', '0', 'off', ' FALSE ', 'false'].map(enforcesDeclaredActions), [true, true, true, true, true, true, false, false]);
  });
  it('every request the bundled connectors make is one their skill declares', async () => {
    // As the connectors' own clients call them (connectors/*/skill/*.py).
    const calls: Record<string, Array<[string, string, string]>> = {
      gmail: [
        ['google-gmail', 'GET', '/gmail/v1/users/me/threads'], ['google-gmail', 'GET', '/gmail/v1/users/me/threads/18c'],
        ['google-gmail', 'GET', '/gmail/v1/users/me/messages/18c/attachments/ANGj'], ['google-gmail', 'POST', '/gmail/v1/users/me/drafts'],
        ['google-calendar', 'GET', '/users/me/calendarList'], ['google-calendar', 'GET', '/calendars/primary/events'],
      ],
      hotmail: [['microsoft-graph', 'GET', '/v1.0/me/messages'], ['microsoft-graph', 'POST', '/v1.0/me/messages'], ['microsoft-graph', 'POST', '/v1.0/me/sendMail']],
      discord: [['discord', 'POST', '/channels/1/messages']],
      'tavily-search': [['tavily', 'POST', '/search'], ['tavily', 'POST', '/extract']],
    };
    for (const [connector, list] of Object.entries(calls)) {
      const actions = actionsOf(connector);
      for (const [route, method, path] of list) assert.ok(actions.some((a) => a.route === route && a.method === method && matchSkillActionPath(a.path, path)), `${connector}: ${method} ${path}`);
    }
  });
  it('until the control plane sends the declared actions, nothing is judged', async () => {
    assert.equal((await send(enforcing, '/microsoft-graph/v1.0/me/events')).status, 200);
    assert.equal(rows.some((r) => String(r.action).includes('DECLARED')), false);
  });

  describe('E11 E8 an agent may take only the actions approved for it (TSK-722)', () => {
    const approved: SkillActionHoldRule[] = [
      { actionId: 'list', route: 'microsoft-graph', method: 'GET', path: '/v1.0/me/messages', hold: false },
      { actionId: 'draft', route: 'microsoft-graph', method: 'POST', path: '/v1.0/me/messages', hold: false },
    ];
    const g = '/microsoft-graph/v1.0/me';
    const last = () => rows.filter((r) => String(r.action).startsWith('EGRESS_DENIED')).at(-1)!;
    beforeEach(() => {
      ctx.actionGrants = approved;
      ctx.grantedActions = grantedOf('hotmail');
    });
    it('forwards an approved action and refuses every other one there, reads included, each with a ledger row', async () => {
      assert.equal((await send(enforcing, `${g}/messages`, 'GET')).status, 200);
      assert.equal((await send(enforcing, `${g}/messages`)).status, 200);
      assert.equal(seen, 2);
      for (const [p, m] of [[`${g}/contacts`, 'GET'], [`${g}/messages`, 'HEAD'], [`${g}/messages`, 'DELETE'], [`${g}/messages/%zz`, 'GET'], [`${g}/messages/../contacts`, 'GET']]) {
        const before = rows.length;
        const r = await send(enforcing, p, m);
        assert.ok(r.status === 403 || r.status === 400, `${m} ${p}: ${r.status}`);
        assert.ok(rows.slice(before).some((x) => String(x.action).startsWith('EGRESS_DENIED')), `${m} ${p} is in the ledger`);
      }
      assert.equal(seen, 2, 'none was sent');
    });
    it('says whether an action is undeclared or only waits for approval', async () => {
      const undeclared = await send(unset, `${g}/contacts/ann`, 'GET');
      assert.deepEqual([undeclared.status, JSON.parse(undeclared.text).error, last().action], [403, 'action_not_declared', 'EGRESS_DENIED_ACTION_NOT_DECLARED']);
      const waiting = await send(unset, `${g}/messages/1/send`);
      const body = JSON.parse(waiting.text);
      assert.deepEqual([waiting.status, body.error, last().action], [403, 'action_not_granted', 'EGRESS_DENIED_ACTION_NOT_GRANTED']);
      assert.match(body.message, /admin can approve it/);
      assert.ok(!JSON.stringify(rows).includes('ann'));
    });
    it('refuses everything at a system with no approved action, and records a useful shape', async () => {
      const r = await send(enforcing, '/plain/v1/users/ann.smith/messages', 'GET');
      assert.equal(r.status, 403);
      assert.deepEqual([last().method, last().pathShape], ['GET', '/v1/users/{}/messages']);
      ctx.actionGrants = [];
      assert.equal((await send(enforcing, `${g}/messages`, 'GET')).status, 403);
      assert.equal(seen, 0);
    });
    it('E9 a hold on the grant holds that action and no other, a read too', async () => {
      ctx.actionGrants = approved.map((a) => ({ ...a, hold: a.actionId === 'list' }));
      assert.equal((await send(enforcing, `${g}/messages`, 'GET')).status, 202);
      assert.equal((await send(enforcing, `${g}/messages`)).status, 200);
      assert.equal(seen, 1);
    });
    it('a changed grant applies to the next request', async () => {
      assert.equal((await send(enforcing, `${g}/messages`, 'GET')).status, 200);
      ctx.actionGrants = approved.filter((a) => a.actionId !== 'list');
      assert.equal((await send(enforcing, `${g}/messages`, 'GET')).status, 403);
      ctx.actionGrants = approved;
      assert.equal((await send(enforcing, `${g}/messages`, 'GET')).status, 200);
    });
    it('the system’s own address is not a way around its grant, by proxy or by tunnel', async () => {
      const { port: up } = upstream.address() as net.AddressInfo;
      const gk = createGatekeeperEgress({
        routes: [{ id: 'crm', kind: 'http', upstream: `http://localhost:${up}/crm` }],
        prices: {}, runTokens: tokens, control, providers: [], contextTtlMs: 0, privateHosts: ['localhost'], resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
      });
      gks.push(gk);
      const port = await listen(gk);
      const tunnel = () => new Promise<number>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: `localhost:${up}`, headers: { 'proxy-authorization': `Bearer ${token}` } });
        req.on('connect', (r, socket) => (socket.destroy(), resolve(r.statusCode ?? 0)));
        req.on('error', reject);
        req.end();
      });
      ctx.policy = { routes: [], hosts: [`localhost:${up}`] };
      assert.equal((await send(port, `http://localhost:${up}/crm/x`, 'GET')).status, 200, 'the host alone, with no grant for a system there');
      assert.equal(await tunnel(), 200);
      ctx.policy = { routes: ['crm'], hosts: [`localhost:${up}`] };
      const r = await send(port, `http://localhost:${up}/crm/x`, 'GET');
      assert.deepEqual([r.status, JSON.parse(r.text).error, JSON.parse(r.text).route], [403, 'action_not_granted', 'crm']);
      assert.equal(await tunnel(), 403);
      assert.deepEqual(rows.filter((x) => x.action === 'EGRESS_DENIED_ACTION_NOT_GRANTED').map((x) => [x.route, x.host]), [['crm', 'localhost'], ['crm', 'localhost']]);
      assert.equal(seen, 1);
    });
    it('with enforcement off it is sent, and recorded', async () => {
      assert.equal((await send(recordOnly, `${g}/contacts`, 'GET')).status, 200);
      assert.equal(rows.filter((r) => r.action === 'EGRESS_UNDECLARED_ACTION').length, 1);
    });
  });
});
