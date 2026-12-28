/**
 * The person's own commands (§6.17 CL11): each is one tool from the catalog the manager uses, named and shaped for typing.
 * Parsing is all they do; whether the person may run a tool, the confirmation before a change and the call itself are
 * `exec.ts`'s, so a command cannot do what the manager could not.
 */

export class UsageError extends Error {}

export type Flags = { json: boolean; yes: boolean; active: boolean; fixtures?: boolean; retired?: boolean; limit?: number; cap?: number; attested?: boolean; noWait?: boolean };

export type CommandSpec = {
  name: string;
  tool: string;
  /** Shown in help, e.g. `/budget <agent> <amount> daily|monthly`. */
  usage: string;
  summary: string;
  group: 'Look' | 'Money' | 'Agents' | 'Approvals' | 'People' | 'Subscriptions';
  parse(args: string[], flags: Flags): Record<string, unknown>;
};

const one = (args: string[], what: string): string => {
  if (args.length !== 1) throw new UsageError(`give ${what}`);
  return args[0];
};
const none = (args: string[]): Record<string, never> => {
  if (args.length) throw new UsageError('this command takes no arguments');
  return {};
};
const idOf = (what: string) => (args: string[]) => ({ id: one(args, what) });

/** Dollars, written plainly: 5, $12.50, 1,250. Not 1e3, 0x10, 1,5 or a bare $. */
const MONEY = /^\$?(\d+|\d{1,3}(,\d{3})+)(\.\d{1,2})?$/;
const MAX_DOLLARS = 1_000_000_000;
export function money(raw: string, what = 'an amount'): number {
  if (!MONEY.test(raw)) throw new UsageError(`${what} must be a number of dollars, like 5 or $12.50`);
  const n = Number(raw.replace(/^\$/, '').replace(/,/g, ''));
  if (n > MAX_DOLLARS) throw new UsageError(`${what} is too large`);
  return n;
}

const PERIODS = new Map<string, 'daily' | 'monthly'>([['daily', 'daily'], ['day', 'daily'], ['monthly', 'monthly'], ['month', 'monthly']]);
const FACTORY_KEYS = new Map<string, string>([['total', 'totalMonthUsd'], ['ai', 'aiMonthUsd'], ['infra', 'infraMonthUsd']]);

export const COMMANDS: CommandSpec[] = [
  { name: 'principals', tool: 'list_principals', usage: '/principals [--retired]', summary: 'people and services the factory knows (--retired includes retired people)', group: 'People', parse: (a, f) => ({ ...none(a), ...(f.retired ? { includeRetired: true } : {}) }) },
  { name: 'principals retire', tool: 'retire_principal', usage: '/principals retire <id>', summary: 'retire a person: revoke all their access and hide them', group: 'People', parse: idOf('a person id') },
  { name: 'principals restore', tool: 'restore_principal', usage: '/principals restore <id>', summary: 'restore a retired person with no roles', group: 'People', parse: idOf('a person id') },
  { name: 'grants', tool: 'list_grants', usage: '/grants [subject]', summary: 'role grants, optionally for one subject', group: 'People', parse: (a) => (a.length > 1 ? (() => { throw new UsageError('give at most one subject'); })() : a[0] ? { subject: a[0] } : {}) },
  { name: 'grant', tool: 'grant_role', usage: '/grant <subject> <role> [fleet|agent:<id>|skill:<id>]', summary: 'grant a role', group: 'People', parse: (a) => { if (a.length < 2 || a.length > 3) throw new UsageError('give a subject, a role and optionally a scope'); return { subject: a[0], role: a[1], ...(a[2] ? { scope: a[2] } : {}) }; } },
  { name: 'revoke-grant', tool: 'revoke_grant', usage: '/revoke-grant <grant id>', summary: 'revoke a grant', group: 'People', parse: idOf('a grant id') },
  { name: 'agents', tool: 'list_agents', usage: '/agents [--fixtures]', summary: 'every agent with its state (--fixtures adds the factory\'s test cartridges)', group: 'Look', parse: (a, f) => ({ ...none(a), ...(f.fixtures ? { includeFixtures: true } : {}) }) },
  { name: 'agent', tool: 'get_agent', usage: '/agent <id>', summary: 'one agent in detail', group: 'Look', parse: idOf('an agent id') },
  { name: 'policy', tool: 'get_agent_policy', usage: '/policy <agent>', summary: "an agent's routes, models and budget", group: 'Look', parse: idOf('an agent id') },
  { name: 'status', tool: 'factory_metrics', usage: '/status', summary: 'active runs, agents by state, spend against budgets', group: 'Look', parse: (a) => none(a) },
  { name: 'readiness', tool: 'get_readiness', usage: '/readiness', summary: 'what is left before the factory works, in fix order', group: 'Look', parse: (a) => none(a) },
  { name: 'runs', tool: 'list_runs', usage: '/runs [agent] [--active] [--limit n]', summary: 'recent runs', group: 'Look', parse: (a, f) => ({ ...(a[0] ? { agent: a[0] } : {}), ...(f.active ? { active: true } : {}), ...(f.limit ? { limit: f.limit } : {}) }) },
  { name: 'run', tool: 'get_run', usage: '/run <id>', summary: 'one run', group: 'Look', parse: idOf('a run id') },
  { name: 'ledger', tool: 'query_ledger', usage: '/ledger [agent] [--limit n]', summary: 'recent audit ledger rows', group: 'Look', parse: (a, f) => ({ ...(a[0] ? { agent: a[0] } : {}), ...(f.limit ? { limit: f.limit } : {}) }) },
  { name: 'models', tool: 'list_models', usage: '/models', summary: 'models the factory offers', group: 'Look', parse: (a) => none(a) },
  { name: 'skills', tool: 'list_skills', usage: '/skills', summary: 'the skills catalog', group: 'Look', parse: (a) => none(a) },
  { name: 'incidents', tool: 'get_triage', usage: '/incidents', summary: 'open faults', group: 'Look', parse: (a) => none(a) },
  { name: 'channels', tool: 'list_channels', usage: '/channels [list]', summary: 'the Slack and Discord channels set up for agents (none by default)', group: 'People', parse: (a) => none(a.filter((w, i) => !(i === 0 && w === 'list'))) },
  {
    name: 'channel-add',
    tool: 'add_channel',
    usage: '/channels add <slack|discord> <display name> <credential name>',
    summary: 'set up a channel; name a stored credential, never paste a secret',
    group: 'People',
    parse: (a) => {
      if (a.length !== 3) throw new UsageError('give slack or discord, a display name (in quotes if it has spaces) and the name of a stored credential');
      return { kind: a[0], displayName: a[1], credentialRef: a[2] };
    },
  },
  { name: 'channel-remove', tool: 'remove_channel', usage: '/channels remove <id>', summary: 'remove a channel (linked ids stay, shown as channel removed)', group: 'People', parse: idOf('a channel id') },
  { name: 'channel-test', tool: 'test_channel', usage: '/channels test <id>', summary: 'check a channel is reachable', group: 'People', parse: idOf('a channel id') },
  { name: 'schedules', tool: 'list_schedules', usage: '/schedules', summary: 'scheduled wake-ups', group: 'Look', parse: (a) => none(a) },

  { name: 'spend', tool: 'get_spend', usage: '/spend', summary: 'spend so far, by agent', group: 'Money', parse: (a) => none(a) },
  {
    name: 'report',
    tool: 'get_spend_report',
    usage: '/report [current|last]',
    summary: 'the monthly spend report (AI and infrastructure)',
    group: 'Money',
    parse: (a) => {
      if (a.length > 1 || (a[0] && a[0] !== 'current' && a[0] !== 'last')) throw new UsageError('say current or last');
      return { period: a[0] ?? 'current' };
    },
  },
  {
    name: 'work',
    tool: 'get_spend_by_work',
    usage: '/work [current|last]',
    summary: 'AI spend by what started the work',
    group: 'Money',
    parse: (a) => {
      if (a.length > 1 || (a[0] && a[0] !== 'current' && a[0] !== 'last')) throw new UsageError('say current or last');
      return { period: a[0] ?? 'current' };
    },
  },
  { name: 'compute', tool: 'get_compute_spend', usage: '/compute', summary: 'infrastructure spend', group: 'Money', parse: (a) => none(a) },
  { name: 'budgets', tool: 'get_factory_budgets', usage: '/budgets', summary: 'the factory-wide monthly budgets', group: 'Money', parse: (a) => none(a) },
  {
    name: 'budget',
    tool: 'set_agent_budget',
    usage: '/budget <agent> <amount> daily|monthly',
    summary: "set an agent's spend limit",
    group: 'Money',
    parse: (a) => {
      if (a.length !== 3) throw new UsageError('usage: /budget <agent> <amount> daily|monthly');
      const period = PERIODS.get(a[2].toLowerCase());
      if (!period) throw new UsageError('the period is daily or monthly');
      return { id: a[0], spendLimitUsd: money(a[1], 'the amount'), period };
    },
  },
  {
    name: 'factory-budget',
    tool: 'set_factory_budgets',
    usage: '/factory-budget total=<$> ai=<$> infra=<$> alert=0.8,1',
    summary: 'set the factory-wide monthly budgets (name only the ones to change)',
    group: 'Money',
    parse: (a) => {
      if (!a.length) throw new UsageError('usage: /factory-budget total=500 ai=300 infra=200 alert=0.8,1');
      const out: Record<string, unknown> = {};
      for (const pair of a) {
        const eq = pair.indexOf('=');
        const k = eq < 0 ? '' : pair.slice(0, eq);
        const v = eq < 0 ? '' : pair.slice(eq + 1);
        if (!k || !v || v.includes('=')) throw new UsageError(`"${pair}" is not name=value`);
        const key = k === 'alert' ? 'alertAt' : FACTORY_KEYS.get(k);
        if (key && key in out) throw new UsageError(`${k} is given twice`);
        if (k === 'alert') {
          const list = v.split(',').map(Number);
          if (!list.length || list.some((n) => !Number.isFinite(n) || n <= 0 || n > 10)) throw new UsageError('alert is fractions like 0.8,1');
          out.alertAt = list;
        } else if (key) out[key] = money(v, k);
        else throw new UsageError(`unknown budget "${k}": use total, ai, infra or alert`);
      }
      return out;
    },
  },

  { name: 'pause', tool: 'pause_agent', usage: '/pause <agent>', summary: 'the kill-switch: stop egress and wake-ups', group: 'Agents', parse: idOf('an agent id') },
  { name: 'resume', tool: 'resume_agent', usage: '/resume <agent>', summary: 'resume a paused or isolated agent', group: 'Agents', parse: idOf('an agent id') },
  { name: 'isolate', tool: 'isolate_agent', usage: '/isolate <agent>', summary: "isolate an agent's egress", group: 'Agents', parse: idOf('an agent id') },
  { name: 'wake', tool: 'wake_agent', usage: '/wake <agent>', summary: 'start a run', group: 'Agents', parse: idOf('an agent id') },
  { name: 'reset', tool: 'reset_agent', usage: '/reset <agent>', summary: "end an agent's runs and put it to sleep", group: 'Agents', parse: idOf('an agent id') },
  { name: 'cancel', tool: 'cancel_run', usage: '/cancel <run id>', summary: 'cancel an active run', group: 'Agents', parse: idOf('a run id') },
  { name: 'retire', tool: 'retire_agent', usage: '/retire <agent>', summary: 'retire an agent (reversible until purged)', group: 'Agents', parse: idOf('an agent id') },
  { name: 'reinstate', tool: 'reinstate_agent', usage: '/reinstate <agent>', summary: 'bring a retired agent back', group: 'Agents', parse: idOf('an agent id') },

  { name: 'approvals', tool: 'list_approvals', usage: '/approvals', summary: 'tool calls held for a person', group: 'Approvals', parse: (a) => none(a) },
  {
    name: 'approve',
    tool: 'decide_approval',
    usage: '/approve <id> [notes] [--cap usd]',
    summary: 'approve a held tool call',
    group: 'Approvals',
    parse: (a, f) => {
      if (!a[0]) throw new UsageError('give an approval id');
      return { id: a[0], decision: 'approve', ...(a.length > 1 ? { notes: a.slice(1).join(' ') } : {}), ...(f.cap !== undefined ? { capUsd: f.cap } : {}) };
    },
  },
  {
    name: 'reject',
    tool: 'decide_approval',
    usage: '/reject <id> [notes]',
    summary: 'reject a held tool call',
    group: 'Approvals',
    parse: (a) => {
      if (!a[0]) throw new UsageError('give an approval id');
      return { id: a[0], decision: 'reject', ...(a.length > 1 ? { notes: a.slice(1).join(' ') } : {}) };
    },
  },

  {
    name: 'subscriptions',
    tool: 'list_subscriptions',
    usage: '/subscriptions [factory|personal]',
    summary: 'connected subscriptions, permitted templates and not-offered vendors',
    group: 'Subscriptions',
    parse: (a) => {
      if (a.length > 1 || (a[0] && a[0] !== 'factory' && a[0] !== 'personal')) {
        throw new UsageError('optional scope must be factory or personal');
      }
      return a[0] ? { scope: a[0] } : {};
    },
  },
  {
    name: 'subscription-spend',
    tool: 'get_subscription_spend',
    usage: '/subscription-spend',
    summary: 'subscription token usage today and this month',
    group: 'Subscriptions',
    parse: (a) => none(a),
  },
  {
    name: 'subscription-connect',
    tool: 'connect_subscription',
    usage: '/subscription-connect <template> [personal|factory] ["name"] --attested',
    summary: 'connect a permitted vendor subscription via device code',
    group: 'Subscriptions',
    parse: (a, f) => {
      if (!a[0] || a.length > 3) {
        throw new UsageError('usage: /subscription-connect <template> [personal|factory] ["name"] --attested');
      }
      if (!f.attested) {
        throw new UsageError('add --attested to confirm the subscription is yours and vendor terms permit this use');
      }
      let scope: 'personal' | 'factory' | undefined;
      let name: string | undefined;
      if (a[1] === 'personal' || a[1] === 'factory') {
        scope = a[1];
        name = a[2];
      } else if (a.length === 2) {
        name = a[1];
      } else if (a.length === 3) {
        throw new UsageError('scope must be personal or factory');
      }
      return {
        templateId: a[0],
        subscriberAttested: true,
        ...(scope ? { scope } : {}),
        ...(name !== undefined ? { name } : {}),
      };
    },
  },
  {
    name: 'subscription-signin',
    tool: 'poll_subscription_signin',
    usage: '/subscription-signin <sign-in id>',
    summary: 'poll a pending subscription device-code sign-in',
    group: 'Subscriptions',
    parse: idOf('a sign-in id'),
  },
  {
    name: 'subscription-reconnect',
    tool: 'reconnect_subscription',
    usage: '/subscription-reconnect <id> --attested',
    summary: 're-authorize a subscription connection via device code',
    group: 'Subscriptions',
    parse: (a, f) => {
      const id = one(a, 'a subscription connection id');
      if (!f.attested) {
        throw new UsageError('add --attested to confirm the subscription is yours and vendor terms permit this use');
      }
      return { id, subscriberAttested: true };
    },
  },
  {
    name: 'subscription-rename',
    tool: 'rename_subscription',
    usage: '/subscription-rename <id> "<new name>"',
    summary: 'rename a subscription connection',
    group: 'Subscriptions',
    parse: (a) => {
      if (a.length < 2) throw new UsageError('give a connection id and a new name');
      const name = a.slice(1).join(' ').trim();
      if (!name) throw new UsageError('the new name cannot be empty');
      return { id: a[0], name };
    },
  },
  {
    name: 'subscription-cap',
    tool: 'set_subscription_cap',
    usage: '/subscription-cap <id> <tokens|none>',
    summary: 'set or clear the daily per-agent token cap on a subscription',
    group: 'Subscriptions',
    parse: (a) => {
      if (a.length !== 2) throw new UsageError('usage: /subscription-cap <id> <tokens|none>');
      const raw = a[1].trim().toLowerCase();
      if (raw === 'none' || raw === 'clear' || raw === 'off') return { id: a[0], cap: null };
      const cleaned = a[1].replace(/,/g, '');
      if (!/^\d+$/.test(cleaned)) throw new UsageError('cap must be a positive whole number of tokens or "none"');
      const cap = Number(cleaned);
      if (!Number.isSafeInteger(cap) || cap < 1) throw new UsageError('cap must be a positive whole number of tokens or "none"');
      return { id: a[0], cap };
    },
  },
  {
    name: 'subscription-discover',
    tool: 'discover_subscription_models',
    usage: '/subscription-discover <id>',
    summary: 'discover models offered by a connected subscription plan',
    group: 'Subscriptions',
    parse: idOf('a subscription connection id'),
  },
  {
    name: 'subscription-add-model',
    tool: 'add_subscription_model',
    usage: '/subscription-add-model <id> <name> <model-id> [<in-$> <out-$>]',
    summary: 'admit a subscription model ($0 BYOM, or priced/$0 factory)',
    group: 'Subscriptions',
    parse: (a) => {
      if (a.length !== 3 && a.length !== 5) {
        throw new UsageError('usage: /subscription-add-model <id> <name> <model-id> [<in-$> <out-$>]');
      }
      return {
        id: a[0],
        name: a[1],
        modelId: a[2],
        ...(a.length === 5
          ? { inputPerMTok: money(a[3], 'input price'), outputPerMTok: money(a[4], 'output price') }
          : {}),
      };
    },
  },
  {
    name: 'subscription-retire-model',
    tool: 'retire_subscription_model',
    usage: '/subscription-retire-model <id> <name>',
    summary: 'retire a subscription model from the catalog',
    group: 'Subscriptions',
    parse: (a) => {
      if (a.length !== 2) throw new UsageError('usage: /subscription-retire-model <id> <name>');
      return { id: a[0], model: a[1] };
    },
  },
  {
    name: 'subscription-disconnect',
    tool: 'disconnect_subscription',
    usage: '/subscription-disconnect <id>',
    summary: 'disconnect a subscription and retire its catalog models',
    group: 'Subscriptions',
    parse: idOf('a subscription connection id'),
  },
];

/** `channels add|remove|test ...` is the command `channel-add|remove|test`; `channels list` is `channels`. */
export function resolveSubcommand(words: string[]): string[] {
  const [name, sub, ...rest] = words;
  if (name?.replace(/^\//, '').toLowerCase() !== 'channels' || !sub) return words;
  if (sub === 'add' || sub === 'remove' || sub === 'test') return [`channel-${sub}`, ...rest];
  return words;
}

export const findCommand = (name: string): CommandSpec | undefined => COMMANDS.find((c) => c.name === name.replace(/^\//, '').toLowerCase());

/** `principals retire <id>` and `principals restore <id>` are two words; every other command is one. */
export function splitCommand(words: string[]): { name: string | undefined; rest: string[] } {
  const [first, second, ...more] = words;
  if (first && /^\/?principals$/i.test(first) && second && /^(retire|restore)$/i.test(second)) {
    return { name: `principals ${second.toLowerCase()}`, rest: more };
  }
  return { name: first, rest: words.slice(1) };
}

/** Words, with "double quotes" kept together. */
export function tokenize(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
}

export function parseFlags(tokens: string[]): { args: string[]; flags: Flags } {
  const flags: Flags = { json: false, yes: false, active: false };
  const args: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '--') {
      args.push(...tokens.slice(i + 1)); // everything after -- is an argument, even if it looks like an option
      break;
    }
    if (t === '--json') flags.json = true;
    else if (t === '--yes' || t === '-y') flags.yes = true;
    else if (t === '--active') flags.active = true;
    else if (t === '--fixtures') flags.fixtures = true;
    else if (t === '--retired') flags.retired = true;
    else if (t === '--attested') flags.attested = true;
    else if (t === '--no-wait') flags.noWait = true;
    else if (t === '--limit') {
      const n = Number(tokens[++i]);
      if (!Number.isInteger(n) || n < 1) throw new UsageError('--limit needs a whole number of 1 or more');
      flags.limit = n;
    } else if (t === '--cap') {
      const raw = tokens[++i];
      if (raw === undefined) throw new UsageError('--cap needs an amount in dollars, like 17 or $17');
      flags.cap = money(raw, '--cap');
    } else if (t.startsWith('--')) throw new UsageError(`unknown option ${t}`);
    else args.push(t);
  }
  return { args, flags };
}

/** The command line as help: grouped, one line each. */
export function commandHelp(): string {
  const groups = ['Look', 'Money', 'Subscriptions', 'Agents', 'Approvals', 'People'] as const;
  return groups
    .map((g) => `${g}:\n${COMMANDS.filter((c) => c.group === g).map((c) => `  ${c.usage.padEnd(46)} ${c.summary}`).join('\n')}`)
    .join('\n');
}
