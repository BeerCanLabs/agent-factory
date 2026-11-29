import { providersFromEnv } from '@beercanlabs/factory-secrets-bind';
import { bearerAuth } from '@beercanlabs/factory-auth';
import { createGatekeeperIngress, type ApprovalAdapter, type ApprovalPrompt } from './index.js';
import { createGatekeeperIngressHttp } from './http.js';
import { createDiscordClient, discordRequester } from './discord.js';
import { createWakePath } from './wake.js';
import { buzzConfigFromEnv, createBuzzHead } from './buzz.js';
import { createBuzzExchangeClient } from '../buzz-exchange.js';
import { initialPresence } from './presence.js';
import { installGracefulShutdown } from '../shutdown.js';

const PORT = parseInt(process.env.PORT || '8090', 10);
const FACTORY_URL = (process.env.FACTORY_URL || 'http://127.0.0.1:8088').replace(/\/$/, '');
const FACTORY_TOKEN = process.env.FACTORY_TOKEN;
const presenceAuth = bearerAuth(
  process.env.GATEKEEPER_INGRESS_TOKEN ? [{ name: 'control-plane', token: process.env.GATEKEEPER_INGRESS_TOKEN, roles: ['operator'] }] : [],
);

const factoryHeaders = () => ({
  'Content-Type': 'application/json',
  ...(FACTORY_TOKEN ? { Authorization: `Bearer ${FACTORY_TOKEN}` } : {}),
});

/** CF4: the factory asks, the ingress posts and reads the answer; this token must hold `gatekeeper-ingress` (approvals.channel). */
const approvals: ApprovalAdapter = {
  async prompts(agentId) {
    const res = await fetch(`${FACTORY_URL}/api/v1/ingress/approval-prompts`, { method: 'POST', headers: factoryHeaders(), body: JSON.stringify({ agentId }) });
    if (!res.ok) throw new Error(`factory answered ${res.status}`);
    return ((await res.json()) as { prompts?: ApprovalPrompt[] }).prompts ?? [];
  },
  async asked(approvalId, channelId) {
    const res = await fetch(`${FACTORY_URL}/api/v1/ingress/approvals/${encodeURIComponent(approvalId)}/asked`, {
      method: 'POST',
      headers: factoryHeaders(),
      body: JSON.stringify({ provider: 'discord', channelId }),
    });
    if (!res.ok) throw new Error(`factory answered ${res.status}`);
  },
  async decide(reply) {
    const res = await fetch(`${FACTORY_URL}/api/v1/ingress/approvals/decision`, {
      method: 'POST',
      headers: factoryHeaders(),
      body: JSON.stringify({ ...reply, provider: 'discord' }),
    });
    if (res.status === 404) return { result: 'unknown' };
    const body = (await res.json().catch(() => ({}))) as { text?: unknown };
    if (res.status >= 500) throw new Error(`factory answered ${res.status}`);
    // The factory's own answer (a decision or a refusal) carries the text to show. Anything without it (a rejected
    // credential, a malformed request) is not an answer: the message goes on as an ordinary one.
    if (typeof body.text !== 'string' || !body.text) {
      console.error(`[gatekeeper-ingress] approval reply: factory answered ${res.status} without a decision`);
      return { result: 'unknown' };
    }
    return { result: 'answered', text: body.text };
  },
};

/** One wake path for every head: a second head calls this same path with its own requester, never a second wake service. */
const wakePath = createWakePath({ factoryUrl: FACTORY_URL, token: FACTORY_TOKEN });

/**
 * TSK-387 / TSK-388: the Buzz head (NIP-29 group chat). `BUZZ_RELAY_URL` (ws/wss), `BUZZ_GROUPS` (comma-separated group ids),
 * optional `BUZZ_INVITE_CODE` and `MAX_A2A_HOPS` configure it; unset, it is `sleeping` on /healthz and boot is unaffected.
 * NIP-42 signing and sender links go through the control plane's exchange, so no nsec is ever in this process (S1);
 * FACTORY_TOKEN must hold `gatekeeper-ingress`.
 */
const buzz = createBuzzHead({
  ...buzzConfigFromEnv(),
  exchange: createBuzzExchangeClient({ factoryUrl: FACTORY_URL, token: FACTORY_TOKEN }),
  wake: wakePath,
});

const door = createGatekeeperIngress({
  approvals,
  discordFactory: createDiscordClient,
  providers: providersFromEnv(),
  // Discord is the first adapter on the shared wake path: it only says who wrote.
  wake: (agentId, msg) => wakePath.wake(agentId, msg, discordRequester(msg)),
  handoff: (msg) => wakePath.handoff(msg.agentId, msg, discordRequester(msg)),
});

let isReconciling = false;

async function reconcileFromFactory() {
  if (isReconciling) return;
  isReconciling = true;
  try {
    const res = await fetch(`${FACTORY_URL}/api/v1/agents`, {
      headers: FACTORY_TOKEN ? { Authorization: `Bearer ${FACTORY_TOKEN}` } : {},
    });
    if (!res.ok) return;
    const agents = (await res.json()) as Array<{
      id: string;
      name?: string;
      role?: string;
      state?: string;
      liveRun?: boolean;
      triggers?: Array<{ type: string; secretRef?: string }>;
    }>;
    const surfaces = agents.flatMap((a) =>
      (a.triggers ?? [])
        .filter((t) => t.type === 'discord')
        .map((t) => ({
          agentId: a.id,
          name: a.name,
          initialPresence: initialPresence(a),
          secretRef: t.secretRef || 'DISCORD_BOT_TOKEN',
        })),
    );
    await door.reconcile(surfaces);
    await buzz.reconcile(agents.map((a) => ({ agentId: a.id, name: a.name, about: a.role, presence: initialPresence(a) })));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[gatekeeper-ingress] reconcile: ${message}`);
  } finally {
    isReconciling = false;
  }
}

const server = createGatekeeperIngressHttp(door, presenceAuth, { buzz });

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[gatekeeper-ingress] idle mailbox on :${PORT} (no Discord app required to deploy)`);
});
installGracefulShutdown(server, {
  name: 'gatekeeper-ingress',
  // Publish `offline` for hosted agents before exiting (bounded so a dead control plane never stalls ECS stop).
  exit: (code) => {
    void Promise.race([buzz.stop().catch(() => {}), new Promise<void>((r) => setTimeout(r, 2000))]).finally(() =>
      process.exit(code),
    );
  },
});

async function pollReconcile() {
  try {
    await reconcileFromFactory();
  } catch {}
  setTimeout(() => void pollReconcile(), 30_000);
}
void pollReconcile();

async function pollApprovals() {
  try {
    await door.askPending();
  } catch {}
  setTimeout(() => void pollApprovals(), 10_000);
}
void pollApprovals();
