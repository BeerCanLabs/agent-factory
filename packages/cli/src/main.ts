#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { FactoryClient } from './client.js';
import { loadConfig, normalizeInstance, parseAuth, parseManager, parseTheme, saveConfig, type CliConfig } from './config.js';
import { defaultStore, forgetSignIn, type CredentialStore } from './credentials.js';
import { knownMethod, makeSession } from './methods.js';
import { repl } from './repl.js';
import { commandHelp } from './commands.js';
import { isCommand, runCommand } from './runner.js';
import { BUILT_IN_COMMANDS as BUILT_IN, moduleTable, parseModuleName, parseModulePath, parsePollMs, runCommandModule } from './command-modules.js';
import { createInterface } from 'node:readline/promises';

const version = (() => {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
  } catch {
    return '0.0.0';
  }
})();

const USAGE = `factory ${version}

  factory                         open the CLI (set up and sign in from inside: /config, /login)
  factory login --url <address>   shortcut: point the CLI at your factory and sign in
  factory logout                  forget the sign-in
  factory whoami                  show who you are signed in as
  factory config get              show the settings
  factory config set <key> <value>  keys: address, auth (auto|cloudflare-access|oidc), theme, manager
  factory install | plan | upgrade | status | teardown | images | update | config ... --deployment <id>
                                  deploy and run your own factory (factory install --help)
  factory readiness               what is left before the factory works (readiness rows in fix order)
  factory <module> ...            run a command module you configured (absolute path; see below)
  factory connector list          list optional connector packages (none are enabled on a fresh install)
  factory connector show <id>     show one connector package
  factory connector add <id>      add a connector package: approve its systems and register its bundled skill; does not grant agent routes or adopt the skill
  factory addon setup <name>      show what an add-on may set up, and what it added
  factory addon approve-setup <name> --prefix <team id prefix> [--new-per-day <teams>] [--serve <agent,...>] [--jobs <agent>=<workflow.yml>,...] [--hook-teams <agent,...>] [--workspace <agent,...>]
  factory addon resume-setup <name>   Let it add new teams again after it was paused
                                  (admins) approve once: people signed in through the add-on then add its products themselves,
                                  on these agents and workflow files only; replaces an earlier approval
  factory addon withdraw-setup <name>  (admins) stop new additions; what was added keeps working
  factory skill pack <dir>        package a skill directory into a conforming .tar.gz
  factory skill register <dir|package.tar.gz>  pack and register a skill package with the factory
  factory skill adopt <agent> <skill> <version> [--redeploy true|false] [--reason <text>]
                               ask to adopt a skill (redeploy on approval defaults to true; --no-redeploy opts out)
  factory skill approve <agent> <skill> [--redeploy true|false] [--reason <text>]
                               approve a pending adoption. Omitting the flag honors the request (redeploy when it did not say)
  factory --manager <id>          use a manager agent with another id for this run
  factory <command> --as user:<email>  (admins) run one command on behalf of a person; ledgered
  factory grants|grant|revoke-grant|principals   people and role grants
  factory keys [revoke <id>]      your API keys (never their secrets; issue or rotate in the console)
  factory --version

Any command from the conversation also runs on its own, for scripts: factory spend --json, factory runs donna --active,
factory budget donna 5 daily --yes. A command that changes state asks first on a terminal and needs --yes anywhere else.

Command modules: \`factory <name> ...\` loads the module you configured as <name> and runs its run(argv, io, ctx).
  Configure with: factory config set module <name>=<absolute path>   (or FACTORY_COMMAND_MODULES=name=/abs/path,...)
  Only absolute paths you configured are loaded, never a package name or a relative path. A module's requests act with
  your full session, including --as: it can do anything you can. Trust only modules you chose.
  factory --verbose <name> ...    print the module's path before it runs
  factory config set poll-ms <ms>   pause between a module's reads, when the module does not set one (default 3000)

${commandHelp()}
`;

/** The address in use: FACTORY_URL, else the saved one. */
async function instanceInUse(): Promise<string> {
  const env = process.env.FACTORY_URL?.trim();
  const instance = env ? normalizeInstance(env) : (await loadConfig()).instance;
  if (!instance) throw new Error('no factory chosen. Run `factory` and use /config, or: factory login <address>');
  return instance;
}

async function setConfig(key: string, value: string, store: CredentialStore): Promise<string> {
  const config: CliConfig = await loadConfig();
  if (key === 'address') {
    const next = normalizeInstance(value);
    if (config.instance && config.instance !== next) {
      // A sign-in belongs to one factory (CL8): moving to another address signs out of the old one, and forgets how it signed in.
      await forgetSignIn(config.instance, store);
      delete config.auth;
    }
    config.instance = next;
  } else if (key === 'auth') {
    const method = parseAuth(value);
    if (method) config.auth = method;
    else delete config.auth;
  } else if (key === 'theme') config.theme = parseTheme(value);
  else if (key === 'manager') config.manager = parseManager(value);
  else if (key === 'poll-ms') config.pollMs = parsePollMs(value);
  else if (key === 'module') {
    // <name>=<absolute path> adds or replaces one; <name>= removes it.
    const at = value.indexOf('=');
    if (at < 0) throw new Error('usage: factory config set module <name>=<absolute path>   (<name>= removes it)');
    const name = parseModuleName(value.slice(0, at).trim());
    if (isCommand(name)) throw new Error(`"${name}" is one of the CLI's own commands; a module cannot take it`);
    const path = value.slice(at + 1).trim();
    const modules = { ...(config.modules ?? {}) };
    if (path === '') delete modules[name];
    else modules[name] = parseModulePath(path);
    if (Object.keys(modules).length) config.modules = modules;
    else delete config.modules;
  } else throw new Error('unknown setting. Keys: address, auth, theme, manager, module, poll-ms');
  await saveConfig(config);
  return `${key} set.`;
}

export type MainStreams = {
  stdout?: { write: (text: string, cb?: () => void) => boolean | void };
  stderr?: { write: (text: string, cb?: () => void) => boolean | void };
};

export type MainOptions = {
  store?: CredentialStore;
  streams?: MainStreams;
};

type AddonApproval = { teamPrefix: string; newTeamsPerDay?: number; agents: Array<{ agent: string; serveTeams: boolean; workflows: string[]; hookTeams?: boolean; workspace?: boolean }> };
type AddonSetup = { approval: (AddonApproval & { approvedBy: string; approvedAt: string }) | null; newTeams: { perDay: number | null; addedLast24Hours: number; paused: boolean; pausedSince: string | null }; teamsUsed: number };

/** §6.20 AS7: the approval of `factory addon approve-setup`. The factory checks the values; this only refuses what it cannot read. */
export function parseAddonApproval(argv: string[]): AddonApproval {
  const given = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i]!, argv[i + 1]];
    if (!['--prefix', '--new-per-day', '--serve', '--jobs', '--hook-teams', '--workspace'].includes(flag)) throw new Error(`unknown option ${flag}; use --prefix, --new-per-day, --serve, --jobs, --hook-teams and --workspace`);
    if (value === undefined || value.startsWith('--') || given.has(flag)) throw new Error(`${flag} takes one value, once`);
    given.set(flag, value);
  }
  const [prefix, perDay] = [given.get('--prefix'), given.get('--new-per-day')];
  if (!prefix) throw new Error('--prefix <text> is needed');
  if (perDay !== undefined && !/^\d+$/.test(perDay)) throw new Error('--new-per-day takes a number');
  const agents = new Map<string, AddonApproval['agents'][number]>();
  const of = (agent: string) => agents.get(agent) ?? agents.set(agent, { agent, serveTeams: false, workflows: [] }).get(agent)!;
  const words = (flag: string) => (given.get(flag) ?? '').split(',').map((w) => w.trim()).filter(Boolean);
  for (const agent of words('--serve')) of(agent).serveTeams = true;
  for (const job of words('--jobs')) {
    const [agent, workflow, more] = job.split('=');
    if (!agent || !workflow || more !== undefined) throw new Error('--jobs lists <agent>=<workflow file>, separated by commas');
    of(agent).workflows.push(workflow);
  }
  for (const agent of words('--hook-teams')) of(agent).hookTeams = true;
  for (const agent of words('--workspace')) of(agent).workspace = true;
  if (!agents.size) throw new Error('name at least one agent with --serve or --jobs');
  return { teamPrefix: prefix, ...(perDay === undefined ? {} : { newTeamsPerDay: Number(perDay) }), agents: [...agents.values()] };
}

function addonSetupText(name: string, { approval, newTeams, teamsUsed }: AddonSetup): string {
  const paused = newTeams.paused ? `Paused since ${newTeams.pausedSince}: it can add no new team. To switch it back on: factory addon resume-setup ${name}\n` : '';
  if (!approval) return `No approval: ${name} can add nothing. ${teamsUsed} team(s) it added before keep working.\n${paused}`;
  const lines = approval.agents.map((a) => `  ${a.agent}: ${[a.serveTeams ? 'serves its teams' : '', a.workflows.length ? `starts ${a.workflows.join(', ')} on the default branch` : '', a.hookTeams ? 'its webhook may name one of these teams' : '', a.workspace ? "works on each team's repositories in its workspace" : ''].filter(Boolean).join('; ')}`);
  return `${name} may add teams whose ids begin with ${approval.teamPrefix} (it has ${teamsUsed}), on these agents:\n${lines.join('\n')}\nApproved by ${approval.approvedBy} at ${approval.approvedAt}.\nNew teams in the last 24 hours: ${newTeams.addedLast24Hours}. More than ${newTeams.perDay} pauses it until an admin switches it back on.\n${paused}`;
}

/**
 * #519: flags for `factory skill adopt` and `factory skill approve`.
 * `--redeploy true|false` (or `--redeploy=true|false`); `--no-redeploy` opts out.
 * `redeploy` is absent when neither flag was passed: adopt then sends true, and approve omits the field
 * so the API keeps the choice stored on the request.
 */
export function parseSkillAdoptionArgs(argv: string[]): { positional: string[]; redeploy?: boolean; reason?: string } | { error: string } {
  const positional: string[] = [];
  let redeploy: boolean | undefined;
  let reason: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--no-redeploy') {
      redeploy = false;
      continue;
    }
    if (a === '--redeploy' || a.startsWith('--redeploy=')) {
      const v = a === '--redeploy' ? argv[++i] : a.slice('--redeploy='.length);
      if (v !== 'true' && v !== 'false') return { error: '--redeploy must be true or false' };
      redeploy = v === 'true';
      continue;
    }
    if (a === '--reason') {
      const v = argv[++i];
      if (!v || v.startsWith('--')) return { error: 'usage: --reason <text>' };
      reason = v;
      continue;
    }
    if (a.startsWith('-')) return { error: `unknown flag ${a}` };
    positional.push(a);
  }
  return { positional, ...(redeploy !== undefined ? { redeploy } : {}), ...(reason ? { reason } : {}) };
}

/** Writes, and returns once the data has been handed on. A pipe takes it in pieces; exiting before then cuts the output off. */
const writeAll = (stream: { write: (text: string, cb?: () => void) => boolean | void }, text: string): Promise<void> =>
  new Promise((resolve) => void stream.write(text, () => resolve()));

/** `factory <command> ...` outside the conversation (§6.17 CL11): output on stdout, anything else on stderr, a failure exits 1. */
async function runOneCommand(argv: string[], store: CredentialStore, actAs: string | undefined, streams: { stdout: { write: (text: string, cb?: () => void) => boolean | void }; stderr: { write: (text: string, cb?: () => void) => boolean | void } }): Promise<number> {
  const instance = await instanceInUse();
  const kind = await knownMethod(instance, (await loadConfig()).auth, store);
  if (!kind) throw new Error(`not signed in to ${instance}. Run: factory login ${instance}`);
  const session = makeSession(kind, instance, { store });
  const client = new FactoryClient({ baseUrl: instance, credential: (refresh) => session.credential(refresh), ...(actAs ? { actAs } : {}) });
  const me = await client.whoami();
  if (actAs) streams.stderr.write(`Acting as ${me.actor} (ledgered).\n`);
  const tty = Boolean(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY); // the question is on stderr, so it must be seen
  const io = {
    note: (t: string) => void streams.stderr.write(`${t}\n`),
    confirm: async (q: string) => {
      if (!tty) {
        streams.stderr.write(`${q.split('\n')[0]}\nThis changes the factory; add --yes to run it from a script.\n`);
        return false;
      }
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      try {
        return /^y(es)?$/i.test((await rl.question(`${q} [y/N] `)).trim());
      } finally {
        rl.close();
      }
    },
  };
  // The script's own arguments, exactly: a note that contains quotes or --yes is one argument, not more words (CL4).
  const out = await runCommand({ client, roles: me.roles, actor: me.actor, argv, io });
  await writeAll(out.ok ? streams.stdout : streams.stderr, `${out.output}\n`);
  return out.ok ? 0 : 1;
}

const INFRA = new Set(['install', 'plan', 'upgrade', 'teardown', 'images', 'update', 'setup']);
export function isInfraCommand(argv: string[]): boolean {
  const [cmd] = argv;
  if (!cmd) return false;
  if (INFRA.has(cmd)) return true;
  return (cmd === 'status' || cmd === 'config') && argv.some((a) => a === '--deployment' || a.startsWith('--deployment='));
}

export async function main(argv: string[], opts: MainOptions = {}): Promise<number> {
  const streams = {
    stdout: opts.streams?.stdout ?? process.stdout,
    stderr: opts.streams?.stderr ?? process.stderr,
  };
  const store = opts.store ?? defaultStore();
  // S9: `--as <principal>` anywhere before `--`: an admin acting for someone (only for one-shot commands).
  const asAt = argv.indexOf('--as');
  const stop = argv.indexOf('--');
  let actAs: string | undefined;
  if (asAt >= 0 && (stop < 0 || asAt < stop)) {
    actAs = argv[asAt + 1];
    if (!actAs || !/^user:[A-Za-z0-9._@+-]{1,200}$/.test(actAs)) throw new Error('usage: --as user:<email>');
    argv = [...argv.slice(0, asAt), ...argv.slice(asAt + 2)];
  }
  // `factory --verbose <name> ...`: say which module file is loaded.
  const verbose = argv[0] === '--verbose';
  if (verbose) argv = argv.slice(1);
  const [cmd, arg] = argv;
  // Infrastructure subcommands (the adopter's own cloud credentials, Terraform runs locally). `status` and `config`
  // go there only with --deployment; without it they keep their meaning on the factory's api/MCP neck.
  if (isInfraCommand(argv)) {
    const infra = await import('@beercanlabs/factory-installer');
    return infra.run(argv, { stdout: streams.stdout, stderr: streams.stderr, version });
  }
  // A command module the person configured (src/command-modules.ts). It runs with the person's own client, so it acts with
  // their full session, `--as` included. Built-in commands always win: a module cannot take one of their names.
  const modules = cmd && !BUILT_IN.has(cmd) && !isCommand(cmd) ? moduleTable((await loadConfig()).modules) : {};
  if (cmd && Object.hasOwn(modules, cmd)) {
    const instance = await instanceInUse();
    const config = await loadConfig();
    const kind = await knownMethod(instance, config.auth, store);
    if (!kind) throw new Error(`not signed in to ${instance}. Run: factory login --url ${instance}`);
    const session = makeSession(kind, instance, { store });
    const client = new FactoryClient({ baseUrl: instance, credential: (refresh) => session.credential(refresh), ...(actAs ? { actAs } : {}) });
    return runCommandModule(cmd, modules[cmd]!, argv.slice(1), {
      instance,
      request: (method, path, body) => client.request(method, path, body),
      version,
      io: { stdout: streams.stdout, stderr: streams.stderr, stdin: process.stdin },
      verbose,
      ...(config.pollMs !== undefined ? { configPollMs: config.pollMs } : {}),
    });
  }
  if (!opts.streams && process.stdout.isTTY && cmd !== 'update') {
    const infra = await import('@beercanlabs/factory-installer');
    await Promise.race([infra.updateNotice(version), new Promise((r) => setTimeout(r, 1500).unref())]);
  }
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') { await writeAll(streams.stdout, USAGE); return 0; }
  if (cmd === '--version' || cmd === '-v') { await writeAll(streams.stdout, `${version}\n`); return 0; }

  if (cmd === 'config') {
    if (arg === 'get') {
      const c = await loadConfig();
      await writeAll(streams.stdout, `address  ${c.instance ?? '(not set)'}\nauth     ${c.auth ?? 'auto'}\ntheme    ${c.theme ?? 'auto'}\nmanager  ${c.manager ?? 'factory-manager'}\npoll-ms  ${c.pollMs ?? '(module or 3000)'}\n${Object.entries(c.modules ?? {}).map(([n, p]) => `module  ${n}=${p}\n`).join('')}`);
      return 0;
    }
    if (arg === 'set') {
      if (!argv[2] || argv[3] === undefined) throw new Error('usage: factory config set <key> <value>');
      await writeAll(streams.stdout, `${await setConfig(argv[2], argv.slice(3).join(' '), store)}\n`);
      return 0;
    }
    throw new Error('usage: factory config get | factory config set <key> <value>');
  }

  if (cmd === 'login') {
    // S13: `factory login --url <address>` (or the address alone): the factory login page in a browser, then a cli key.
    const addr = arg === '--url' ? argv[2] : arg;
    if (!addr) throw new Error('usage: factory login --url <address>');
    const instance = normalizeInstance(addr);
    const saved = await loadConfig();
    await makeSession('factory', instance, { store, say: (t) => void streams.stdout.write(`${t}\n`) }).login();
    // A sign-in belongs to one factory (CL8): the old address is signed out once the new one is signed in.
    if (saved.instance && saved.instance !== instance) await forgetSignIn(saved.instance, store);
    await saveConfig({ ...saved, instance, auth: 'factory' });
    await writeAll(streams.stdout, `Signed in to ${instance}.\n`);
    return 0;
  }

  if (cmd === 'keys') {
    // S9: your own keys, outside the tool catalog (CL6: no tool reads or sends a credential). Secrets are never shown.
    const instance = await instanceInUse();
    const kind = await knownMethod(instance, (await loadConfig()).auth, store);
    if (!kind) throw new Error(`not signed in to ${instance}. Run: factory login --url ${instance}`);
    const session = makeSession(kind, instance, { store });
    const client = new FactoryClient({ baseUrl: instance, credential: (refresh) => session.credential(refresh), ...(actAs ? { actAs } : {}) });
    if (arg === 'revoke') {
      const id = argv[2];
      if (!id || !/^[A-Za-z0-9._:-]{1,128}$/.test(id)) throw new Error('usage: factory keys revoke <id>');
      const r = await client.request('DELETE', `/api/v1/keys/${encodeURIComponent(id)}`);
      if (r.status >= 300) throw new Error(`the factory refused (HTTP ${r.status})`);
      await writeAll(streams.stdout, `Revoked ${id}.\n`);
      return 0;
    }
    if (arg) throw new Error('usage: factory keys [revoke <id>]');
    const r = await client.request('GET', '/api/v1/keys');
    if (r.status !== 200) throw new Error(`the factory refused (HTTP ${r.status})`);
    const keys = ((r.body as { keys?: Array<Record<string, unknown>> }).keys ?? []).map((k) => `${k.id}  ${k.deviceFamily ?? '-'}  ${k.revokedAt ? 'revoked' : 'active'}  ${k.lastUsedAt ?? ''}`.trimEnd());
    await writeAll(streams.stdout, `${keys.join('\n') || 'No keys.'}\n`);
    return 0;
  }

  if (cmd === 'speak-as' || cmd === 'speakas') {
    // Admin-managed grants: a client may open conversations as enrolled household members.
    const instance = await instanceInUse();
    const kind = await knownMethod(instance, (await loadConfig()).auth, store);
    if (!kind) throw new Error(`not signed in to ${instance}. Run: factory login --url ${instance}`);
    const session = makeSession(kind, instance, { store });
    const client = new FactoryClient({ baseUrl: instance, credential: (refresh) => session.credential(refresh), ...(actAs ? { actAs } : {}) });
    const sub = arg ?? 'list';
    const rest = argv.slice(2);
    const flag = (name: string): string | undefined => {
      const i = rest.indexOf(name);
      if (i < 0 || rest[i + 1] === undefined) return undefined;
      return rest[i + 1];
    };
    const flags = (name: string): string[] => {
      const out: string[] = [];
      for (let i = 0; i < rest.length; i++) if (rest[i] === name && rest[i + 1]) out.push(rest[++i]!);
      return out;
    };
    const fail = (r: { status: number; body: unknown }, usage: string) => {
      if (r.status >= 300) {
        const body = r.body as { error?: string; message?: string };
        throw new Error(body?.message ? `${body.error}: ${body.message}` : `the factory refused (HTTP ${r.status})`);
      }
    };
    if (sub === 'list') {
      const c = flag('--client');
      const qs = c ? `?client=${encodeURIComponent(c)}` : '';
      const r = await client.request('GET', `/api/v1/speak-as-grants${qs}`);
      fail(r, 'factory speak-as list [--client agent:<id>]');
      const grants = ((r.body as { grants?: unknown[] }).grants ?? []);
      await writeAll(streams.stdout, `${grants.length ? JSON.stringify(grants, null, 2) : 'No speak-as grants.'}\n`);
      return 0;
    }
    if (sub === 'show') {
      const id = rest[0];
      if (!id) throw new Error('usage: factory speak-as show <grant-id>');
      const r = await client.request('GET', `/api/v1/speak-as-grants/${encodeURIComponent(id)}`);
      fail(r, 'factory speak-as show <grant-id>');
      await writeAll(streams.stdout, `${JSON.stringify((r.body as { grant?: unknown }).grant ?? r.body, null, 2)}\n`);
      return 0;
    }
    if (sub === 'grant' || sub === 'create') {
      const grantClient = flag('--client');
      const member = flag('--member') ?? flag('--user');
      if (!grantClient || !member) throw new Error('usage: factory speak-as grant --client agent:<id> --member user:<email> [--alias dale] [--agents donna,higgins] [--relationship owner|family|child] [--days 90] [--expires <iso>] [--purpose "<text>"]');
      const aliases = flags('--alias');
      const agentsRaw = flag('--agents');
      const days = flag('--days');
      const expiresFlag = flag('--expires');
      let expiresAt: string | null = expiresFlag ?? null;
      if (!expiresAt && days) {
        const n = Number(days);
        if (!Number.isFinite(n) || n <= 0) throw new Error('--days must be a positive number');
        expiresAt = new Date(Date.now() + n * 86400000).toISOString();
      }
      const purpose = flag('--purpose');
      const memberBody: Record<string, unknown> = { principalId: member };
      if (aliases.length) memberBody.aliases = aliases;
      if (agentsRaw) memberBody.targetAgents = agentsRaw.split(',').map((s) => s.trim()).filter(Boolean);
      const relationship = flag('--relationship');
      if (relationship) memberBody.relationship = relationship;
      const r = await client.request('POST', '/api/v1/speak-as-grants', {
        client: grantClient,
        members: [memberBody],
        expiresAt,
        ...(purpose ? { purpose } : {}),
      });
      fail(r, 'factory speak-as grant');
      await writeAll(streams.stdout, `${JSON.stringify((r.body as { grant?: unknown }).grant ?? r.body, null, 2)}\n`);
      return 0;
    }
    if (sub === 'enroll') {
      const id = rest[0];
      const member = flag('--member') ?? flag('--user');
      if (!id || !member) throw new Error('usage: factory speak-as enroll <grant-id> --member user:<email> [--alias name] [--agents higgins] [--relationship owner|family|child]');
      const aliases = flags('--alias');
      const agentsRaw = flag('--agents');
      const body: Record<string, unknown> = { principalId: member };
      if (aliases.length) body.aliases = aliases;
      if (agentsRaw) body.targetAgents = agentsRaw.split(',').map((s) => s.trim()).filter(Boolean);
      const relationship = flag('--relationship');
      if (relationship) body.relationship = relationship;
      const r = await client.request('POST', `/api/v1/speak-as-grants/${encodeURIComponent(id)}/members`, body);
      fail(r, 'factory speak-as enroll');
      await writeAll(streams.stdout, `${JSON.stringify((r.body as { grant?: unknown }).grant ?? r.body, null, 2)}\n`);
      return 0;
    }
    if (sub === 'unenroll') {
      const id = rest[0];
      const member = flag('--member') ?? flag('--user') ?? rest[1];
      if (!id || !member) throw new Error('usage: factory speak-as unenroll <grant-id> --member user:<email>');
      const r = await client.request('DELETE', `/api/v1/speak-as-grants/${encodeURIComponent(id)}/members/${encodeURIComponent(member)}`);
      fail(r, 'factory speak-as unenroll');
      await writeAll(streams.stdout, `${JSON.stringify((r.body as { grant?: unknown }).grant ?? r.body, null, 2)}\n`);
      return 0;
    }
    if (sub === 'revoke') {
      const id = rest[0];
      if (!id) throw new Error('usage: factory speak-as revoke <grant-id>');
      const r = await client.request('DELETE', `/api/v1/speak-as-grants/${encodeURIComponent(id)}`);
      fail(r, 'factory speak-as revoke');
      await writeAll(streams.stdout, `Revoked ${id}.\n`);
      return 0;
    }
    throw new Error('usage: factory speak-as list|show|grant|enroll|unenroll|revoke');
  }

  if (cmd === 'logout' || cmd === 'whoami') {
    const instance = await instanceInUse();
    const kind = await knownMethod(instance, (await loadConfig()).auth, store);
    if (!kind) {
      if (cmd === 'logout') { await writeAll(streams.stdout, `Not signed in to ${instance}.\n`); return 0; }
      throw new Error(`not signed in to ${instance}. Run: factory login ${instance}`);
    }
    const session = makeSession(kind, instance, { store });
    if (cmd === 'logout') {
      await session.logout();
      await writeAll(streams.stdout, `Signed out of ${instance}.\n`);
      return 0;
    }
    const me = await new FactoryClient({ baseUrl: instance, credential: (refresh) => session.credential(refresh) }).whoami();
    await writeAll(streams.stdout, `${me.actor} (${me.roles.join(', ') || 'no role'}) at ${instance}\n`);
    return 0;
  }

  if (cmd === 'addon') {
    const usage = 'usage: factory addon setup <name> | factory addon approve-setup <name> --prefix fleet- [--new-per-day 20] [--serve <agent,...>] [--jobs <agent>=<workflow.yml>,...] [--hook-teams <agent,...>] [--workspace <agent,...>] | factory addon resume-setup <name> | factory addon withdraw-setup <name>';
    const name = argv[2];
    const method = ({ setup: 'GET', 'approve-setup': 'PUT', 'resume-setup': 'POST', 'withdraw-setup': 'DELETE' } as Record<string, string>)[arg ?? ''];
    if (!method || !name || name.startsWith('--')) throw new Error(usage);
    const body = method === 'PUT' ? parseAddonApproval(argv.slice(3)) : undefined;
    const instance = await instanceInUse();
    const kind = await knownMethod(instance, (await loadConfig()).auth, store);
    if (!kind) throw new Error(`not signed in to ${instance}. Run: factory login --url ${instance}`);
    const session = makeSession(kind, instance, { store });
    const client = new FactoryClient({ baseUrl: instance, credential: (refresh) => session.credential(refresh), ...(actAs ? { actAs } : {}) });
    const r = await client.request(method, `/api/v1/addons/${encodeURIComponent(name)}/setup-approval${method === 'POST' ? '/resume' : ''}`, body);
    if (r.status !== 200) {
      streams.stderr.write(`addon ${arg} failed (HTTP ${r.status}): ${JSON.stringify(r.body)}\n`);
      return 1;
    }
    await writeAll(streams.stdout, addonSetupText(name, r.body as AddonSetup));
    return 0;
  }

  if (cmd === 'connector') {
    const sub = arg;
    const instance = await instanceInUse();
    const config = await loadConfig();
    const kind = await knownMethod(instance, config.auth, store);
    if (!kind) throw new Error(`not signed in to ${instance}. Run: factory login --url ${instance}`);
    const session = makeSession(kind, instance, { store });
    const client = new FactoryClient({ baseUrl: instance, credential: (refresh) => session.credential(refresh), ...(actAs ? { actAs } : {}) });
    if (sub === 'list') {
      const r = await client.request('GET', '/api/v1/connectors');
      if (r.status !== 200) {
        streams.stderr.write(`connector list failed (HTTP ${r.status})\n`);
        return 1;
      }
      const connectors = ((r.body as { connectors?: Array<{ id: string; name: string; description: string }> })?.connectors) ?? [];
      if (connectors.length === 0) await writeAll(streams.stdout, 'No connector packages are available.\n');
      for (const c of connectors) await writeAll(streams.stdout, `${c.id}\t${c.name}\t${c.description}\n`);
      return 0;
    }
    if (sub === 'show') {
      const id = argv[2];
      if (!id) throw new Error('usage: factory connector show <id>');
      const r = await client.request('GET', `/api/v1/connectors/${encodeURIComponent(id)}`);
      if (r.status !== 200) {
        streams.stderr.write(`connector show failed (HTTP ${r.status})\n`);
        return 1;
      }
      await writeAll(streams.stdout, `${JSON.stringify(r.body, null, 2)}\n`);
      return 0;
    }
    if (sub === 'add') {
      const id = argv[2];
      if (!id) throw new Error('usage: factory connector add <id> [--buzz-upstream https://relay.example]');
      const up = argv.indexOf('--buzz-upstream');
      const body = up >= 0 && argv[up + 1] ? { buzzUpstream: argv[up + 1] } : {};
      const r = await client.request('POST', `/api/v1/connectors/${encodeURIComponent(id)}/add`, body);
      if (r.status !== 201) {
        streams.stderr.write(`connector add failed (HTTP ${r.status}): ${JSON.stringify(r.body)}\n`);
        return 1;
      }
      await writeAll(streams.stdout, `Added connector ${id}. Systems: ${JSON.stringify((r.body as { added?: string[] }).added ?? [])}. No agent was granted those routes.\n`);
      const skill = (r.body as { skill?: { id?: string; registered?: boolean; alreadyRegistered?: boolean; error?: string } | null }).skill;
      if (skill?.registered) {
        await writeAll(streams.stdout, skill.alreadyRegistered
          ? `Bundled skill ${skill.id} is already registered. Adopt it on an agent when you choose; adding the package does not adopt it.\n`
          : `Registered bundled skill ${skill.id}. Adopt it on an agent when you choose; adding the package does not adopt it.\n`);
      } else if (skill?.error) {
        await writeAll(streams.stdout, `Bundled skill was not registered (${skill.error}).\n`);
      }
      return 0;
    }
    throw new Error('usage: factory connector list | factory connector show <id> | factory connector add <id>');
  }

  if (cmd === 'skill') {
    const sub = arg;
    if (sub === 'pack') {
      const dir = argv[2];
      if (!dir) throw new Error('usage: factory skill pack <dir> [--out <file>]');
      const { packSkillPackage } = await import('@beercanlabs/factory-contract');
      const res = await packSkillPackage(dir, {
        onWarning: (msg) => streams.stderr.write(`warning: ${msg}\n`),
      });
      if (!res.ok) {
        streams.stderr.write(`package invalid:\n${res.issues.map((i) => `  - ${i}`).join('\n')}\n`);
        return 1;
      }
      const outIdx = argv.indexOf('--out');
      const outFile = outIdx >= 0 && argv[outIdx + 1] ? argv[outIdx + 1] : `${res.manifest.id}-${res.manifest.version}.tar.gz`;
      const { writeFileSync } = await import('node:fs');
      writeFileSync(outFile, res.buffer);
      await writeAll(streams.stdout, `Packed ${res.manifest.id}@${res.manifest.version} (${res.files.length} files, ${res.buffer.length} bytes, SHA-256: ${res.sha256}) -> ${outFile}\n`);
      return 0;
    }
    if (sub === 'register') {
      const dir = argv[2];
      if (!dir) {
        streams.stderr.write('usage: factory skill register <dir|package.tar.gz>\n');
        return 1;
      }
      const { existsSync, statSync, readFileSync } = await import('node:fs');
      if (!existsSync(dir)) {
        streams.stderr.write(`skill source not found: ${dir}\n`);
        return 1;
      }
      const { packSkillPackage } = await import('@beercanlabs/factory-contract');
      let buffer: Buffer;
      let manifest: { id: string; version: string } | undefined;
      const st = statSync(dir);
      if (st.isDirectory()) {
        const packRes = await packSkillPackage(dir, {
          onWarning: (msg) => streams.stderr.write(`warning: ${msg}\n`),
        });
        if (!packRes.ok) {
          streams.stderr.write(`package invalid:\n${packRes.issues.map((i) => `  - ${i}`).join('\n')}\n`);
          return 1;
        }
        buffer = packRes.buffer;
        manifest = packRes.manifest;
      } else {
        buffer = readFileSync(dir);
      }
      const instance = await instanceInUse();
      const kind = await knownMethod(instance, (await loadConfig()).auth, store);
      if (!kind) throw new Error(`not signed in to ${instance}. Run: factory login ${instance}`);
      const session = makeSession(kind, instance, { store });
      const client = new FactoryClient({ baseUrl: instance, credential: (refresh) => session.credential(refresh) });
      let r;
      try {
        r = await client.uploadSkillPackage(buffer);
      } catch (err) {
        streams.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
        return 1;
      }
      if (r.status === 201) {
        const b = r.body as { id?: string; version?: string; packageHash?: string; skill?: { id: string; version: string } };
        const id = b?.id ?? b?.skill?.id ?? manifest?.id;
        const version = b?.version ?? b?.skill?.version ?? manifest?.version;
        await writeAll(streams.stdout, `Registered ${id}@${version} (HTTP 201 Created)\n`);
        return 0;
      } else {
        const b = r.body as { error?: string; reasons?: string[]; message?: string };
        const reasons = b?.reasons?.length ? b.reasons.join('\n  - ') : (b?.message ?? b?.error ?? JSON.stringify(b));
        streams.stderr.write(`Registration failed (HTTP ${r.status}):\n  - ${reasons}\n`);
        return 1;
      }
    }
    if (sub === 'adopt' || sub === 'approve') {
      const parsed = parseSkillAdoptionArgs(argv.slice(2));
      if ('error' in parsed) {
        streams.stderr.write(`${parsed.error}\n`);
        return 1;
      }
      const usage = sub === 'adopt'
        ? 'usage: factory skill adopt <agent> <skill> <version> [--redeploy true|false] [--no-redeploy] [--reason <text>]'
        : 'usage: factory skill approve <agent> <skill> [--redeploy true|false] [--no-redeploy] [--reason <text>]';
      if (sub === 'adopt' && parsed.positional.length !== 3) {
        streams.stderr.write(`${usage}\n`);
        return 1;
      }
      if (sub === 'approve' && parsed.positional.length !== 2) {
        streams.stderr.write(`${usage}\n`);
        return 1;
      }
      const instance = await instanceInUse();
      const kind = await knownMethod(instance, (await loadConfig()).auth, store);
      if (!kind) throw new Error(`not signed in to ${instance}. Run: factory login ${instance}`);
      const session = makeSession(kind, instance, { store });
      const client = new FactoryClient({ baseUrl: instance, credential: (refresh) => session.credential(refresh) });
      const [agentId, skillId, version] = parsed.positional;
      // Adopt records a choice, defaulting to redeploy. Approve sends the field only when the flag was passed,
      // so an omitted flag leaves a stored `redeploy: false` in place (decideAdoption).
      const redeploy = sub === 'adopt' ? parsed.redeploy !== false : parsed.redeploy;
      const body = {
        ...(redeploy !== undefined ? { redeploy } : {}),
        ...(parsed.reason ? { reason: parsed.reason } : {}),
        ...(sub === 'adopt' ? { skillId, version } : {}),
      };
      const path = sub === 'adopt'
        ? `/api/v1/agents/${encodeURIComponent(agentId)}/skills`
        : `/api/v1/agents/${encodeURIComponent(agentId)}/skills/${encodeURIComponent(skillId)}/adoption/approve`;
      const r = await client.request('POST', path, body);
      const b = r.body as { error?: string; message?: string; version?: string; configVersion?: number; redeploy?: boolean; apply?: { status?: string; reason?: string }; state?: string };
      if (r.status >= 300) {
        streams.stderr.write(`${sub === 'adopt' ? 'Adoption request' : 'Approval'} failed (HTTP ${r.status}): ${b?.message ?? b?.error ?? JSON.stringify(b)}\n`);
        return 1;
      }
      const resolved = typeof b?.redeploy === 'boolean' ? b.redeploy : redeploy;
      const choice = resolved === false ? 'no' : 'yes';
      if (sub === 'adopt') {
        await writeAll(streams.stdout, `Requested ${skillId}@${version} for ${agentId} (redeploy on approval: ${choice}) (HTTP ${r.status})\n`);
        return 0;
      }
      const apply = b?.apply;
      const applyText = apply?.status === 'skipped' && apply.reason
        ? `skipped (${apply.reason})`
        : (apply?.status ?? 'unknown');
      await writeAll(streams.stdout, `Approved ${skillId}@${b?.version ?? '?'} for ${agentId} (configuration v${b?.configVersion ?? '?'}; redeploy: ${choice}). Apply: ${applyText}. (HTTP ${r.status})\n`);
      return 0;
    }
    throw new Error('usage: factory skill pack <dir> | factory skill register <dir|package.tar.gz> | factory skill adopt <agent> <skill> <version> | factory skill approve <agent> <skill>');
  }

  if (cmd && isCommand(cmd)) return await runOneCommand(argv, store, actAs, streams);

  const m = argv.indexOf('--manager');
  const stray = argv.filter((_, i) => m < 0 || (i !== m && i !== m + 1));
  if (stray.length) throw new Error(`unknown command "${stray[0]}". factory --help lists them.`);
  if (m >= 0 && !argv[m + 1]) throw new Error('usage: factory --manager <agent id>');
  await repl({ version, store, managerOverride: m >= 0 ? argv[m + 1] : undefined });
  return 0;
}

const isMain = (): boolean => {
  try {
    const entry = process.argv[1];
    if (!entry) return false;
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};

if (isMain()) {
  // `factory ledger --json | head`: a reader that closes early is not an error worth a stack trace.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE') process.exit(0);
      throw err;
    });
  }

  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}

