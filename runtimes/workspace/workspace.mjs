/**
 * RT10: one job's workspace. A private folder owned by the build user, a fresh copy of each approved repository the agent
 * opens, and the tools to work in it. Every command, and git itself, runs as the build user with a clean environment.
 */
import http from 'node:http';
import https from 'node:https';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { sharedNetworkProblem } from './platform.mjs';
import { createProxy } from './proxy.mjs';

const FILES = fileURLToPath(new URL('./files.mjs', import.meta.url));
const MAX_OUTPUT = 16_000;
const DEFAULT_SECONDS = 300;
const MAX_SECONDS = 1200;
const COPY_DEPTH = '50';
const BRANCH = /^(?!\/|-|.*(?:\.\.|\/\/|@\{|\.lock$|\.$|\/$))[A-Za-z0-9._/-]{1,200}$/;

const str = (description) => ({ type: 'string', description });
const int = (description) => ({ type: 'integer', description });
const repository = str('The repository, as owner/name.');
const tool = (name, description, properties, required) => ({ name, description, parameters: { type: 'object', properties, required } });

export const TOOLS = [
  tool('workspace_open', 'Copy an approved repository into this job’s own workspace and start a branch for the job. Do this before any other workspace tool. Give `branch` only to continue a branch that already exists.', { repository, branch: str('An existing branch to continue, never the default branch. Leave out to start a new one.') }, ['repository']),
  tool('workspace_run', `Run a shell command in the repository and return its exit code and output. Use it to install packages, build and test. It has no keys and reaches only approved repositories and package sites. It is stopped after timeout_seconds (${DEFAULT_SECONDS} unless you say otherwise, at most ${MAX_SECONDS}), and nothing it starts keeps running afterwards.`, { repository, command: str('The command, for bash.'), timeout_seconds: int('Seconds before it is stopped.') }, ['repository', 'command']),
  tool('workspace_read_file', 'Read a text file of the repository.', { repository, path: str('Path inside the repository.'), offset: int('First line, from 1.'), limit: int('How many lines, at most 2000.') }, ['repository', 'path']),
  tool('workspace_write_file', 'Create or replace a text file of the repository.', { repository, path: str('Path inside the repository.'), content: str('The whole new content.') }, ['repository', 'path', 'content']),
  tool('workspace_edit_file', 'Replace one passage of a file. old_text must be in the file exactly once.', { repository, path: str('Path inside the repository.'), old_text: str('The exact text to replace.'), new_text: str('What to put in its place.') }, ['repository', 'path', 'old_text', 'new_text']),
  tool('workspace_list_files', 'List the files of the repository, or of a folder in it.', { repository, path: str('A folder. Leave out for all.') }, ['repository']),
  tool('workspace_search', 'Search the text of the repository’s files with an extended regular expression.', { repository, pattern: str('The expression.'), path: str('A file or folder to search in. Leave out for all.') }, ['repository', 'pattern']),
  tool('workspace_push', 'Commit every change in the repository and push the job’s branch. The default branch is never pushed to.', { repository, message: str('The commit message.') }, ['repository', 'message']),
  tool('workspace_open_pull_request', 'Open a pull request from the job’s pushed branch to the default branch.', { repository, title: str('The title.'), body: str('What changed and how it was tested.') }, ['repository', 'title', 'body']),
];

/** Keeps the start and the end of a long output: the command's first lines and its failure. */
export function shorten(text, max = MAX_OUTPUT) {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n[… ${text.length - 2 * half} characters left out …]\n${text.slice(-half)}`;
}

export class Workspace {
  /** `helper` is the as-builder program; `setting` is what the factory approved for this run; `platform` is for tests. */
  constructor({ helper, setting, egressUrl, token, runId, agentId, folderRoot = '/tmp', log = console.error, platform }) {
    Object.assign(this, { helper, setting, egressUrl, token, log, folderRoot, platform });
    /** How a command is started: on a network of its own, or nothing when it shares the container's. */
    this.network = [];
    this.branch = `agent/${String(runId).replace(/[^A-Za-z0-9-]/g, '-')}`;
    this.author = String(agentId || 'agent').replace(/[^A-Za-z0-9._-]/g, '-');
    this.root = `${folderRoot}/workspace-${randomBytes(8).toString('hex')}`;
    this.open = new Map();
    this.proxy = createProxy({ egressUrl, token, repositories: setting.repositories, packageSites: setting.packageSites ?? [] });
    this.last = Promise.resolve();
  }

  async start() {
    const ready = await this.#stop();
    if (ready !== 0) throw new Error(`the build user is not set up (${ready})`);
    await this.proxy.listen();
    await this.#separateNetwork();
    for (const dir of [this.root, `${this.root}/home`, `${this.root}/tmp`]) {
      const made = await this.#spawn(['mkdir', '-m', '700', dir]);
      if (made.code !== 0) throw new Error(`the workspace folder could not be made: ${made.output}`);
    }
  }

  /** Commands get a network with nothing in it but the proxy. Where that cannot be made, only a container with no identity to give away will do. */
  async #separateNetwork() {
    this.door = mkdtempSync(`${this.folderRoot}/workspace-door-`);
    chmodSync(this.door, 0o711);
    await this.proxy.listenAt(`${this.door}/proxy`);
    const own = ['--own-network', String(this.proxy.port), `${this.door}/proxy`];
    const tried = await this.#spawn([...own, 'true']);
    if (tried.code === 0) {
      this.network = own;
      return;
    }
    const problem = await sharedNetworkProblem(this.platform);
    if (problem) throw new Error(problem);
    this.log(`[workspace] commands share this container's network: ${tried.output.trim()}`);
  }

  /** Ends everything the build user runs and removes its files. Safe to call twice. */
  async destroy() {
    await this.proxy.close().catch(() => undefined);
    await this.#stop();
    const gone = await this.#spawn(['rm', '-rf', this.root]);
    if (gone.code !== 0) this.log(`[workspace] its files could not all be removed: ${gone.output}`);
    if (this.door) rmSync(this.door, { recursive: true, force: true });
  }

  env() {
    const proxy = this.proxy.url;
    return {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: `${this.root}/home`,
      TMPDIR: `${this.root}/tmp`,
      LANG: 'C.UTF-8',
      CI: 'true',
      HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, https_proxy: proxy,
      NO_PROXY: 'localhost,127.0.0.1', no_proxy: 'localhost,127.0.0.1',
      GIT_TERMINAL_PROMPT: '0',
      // A dependency or submodule named by its usual address is fetched the same way, from approved repositories only.
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: `url.${proxy}/git/.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/',
      GIT_CONFIG_KEY_1: `url.${proxy}/git/.insteadOf`, GIT_CONFIG_VALUE_1: 'git@github.com:',
    };
  }

  #spawn(argv, { input, seconds = 120 } = {}) {
    if (this.unclean) return Promise.resolve({ code: 126, out: '', output: 'an earlier command could not be ended, so this workspace takes no more', timedOut: false });
    return new Promise((resolve) => {
      const child = spawn(this.helper, [...this.network, ...argv], { cwd: '/', env: this.env(), stdio: ['pipe', 'pipe', 'pipe'] });
      let output = '';
      let out = '';
      let timedOut = false;
      const take = (chunk) => {
        // Only the start and the end are kept, so a command that prints without end does not fill the memory.
        output += chunk;
        if (output.length > 8 * MAX_OUTPUT) output = shorten(output, 2 * MAX_OUTPUT);
      };
      child.stdout.setEncoding('utf8').on('data', (c) => { if (out.length < 16 * 1024 * 1024) out += c; take(c); });
      child.stderr.setEncoding('utf8').on('data', take);
      child.stdin.on('error', () => undefined);
      child.stdin.end(input ?? '');
      const timer = setTimeout(() => {
        timedOut = true;
        void this.#stop();
      }, seconds * 1000);
      child.once('error', (err) => { clearTimeout(timer); resolve({ code: 126, out: '', output: err.message, timedOut }); });
      // Whatever the command left running ends with it, before the next command starts.
      let stopped;
      child.once('exit', () => { stopped = this.#stop().then((code) => { if (code !== 0) this.unclean = true; }); });
      child.once('close', async (code, signal) => {
        clearTimeout(timer);
        await stopped;
        resolve({ code: code ?? (signal ? 137 : 1), out, output, timedOut });
      });
    });
  }

  /** Ends every process of the build user, and says whether that was done: 0 when it was. */
  #stop() {
    return new Promise((resolve) => {
      const child = spawn(this.helper, ['--stop'], { stdio: 'ignore', env: {}, cwd: '/' });
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      const done = (code) => { clearTimeout(timer); resolve(typeof code === 'number' ? code : 126); };
      child.once('error', done);
      child.once('exit', done);
    });
  }

  /** Runs in a repository's folder, stepping into it as the build user, since the agent's user cannot. */
  #in(copy, argv, opts) {
    return this.#spawn(['sh', '-c', 'cd "$0" && exec "$@"', copy.dir, ...argv], opts);
  }

  /** The repository's own settings cannot make git run a program for the workspace's own steps. */
  #git(copy, args, opts) {
    const safe = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false', '-c', 'credential.helper=', '-c', `user.name=${this.author}`, '-c', `user.email=${this.author}@factory.invalid`];
    return this.#in(copy, ['git', ...safe, ...args], opts);
  }

  /** One tool call at a time: when a command ends, whatever it left running ends too, and that must not be another call's. */
  call(name, args) {
    const next = this.last.then(() => this.#call(name, args ?? {})).catch((err) => ({ error: err instanceof Error ? err.message : String(err) }));
    this.last = next;
    return next;
  }

  async #call(name, args) {
    const wanted = String(args.repository ?? '');
    const approved = this.setting.repositories.find((r) => r.toLowerCase() === wanted.toLowerCase());
    if (!approved) return { error: `${wanted || 'that'} is not an approved repository`, approved: this.setting.repositories };
    if (name === 'workspace_open') return this.#open(approved, args.branch);
    const copy = this.open.get(approved);
    if (!copy) return { error: `open ${approved} with workspace_open first` };
    const files = async (action, rest) => {
      const done = await this.#in(copy, ['node', FILES], { input: JSON.stringify({ action, ...rest }) });
      try {
        return JSON.parse(done.out);
      } catch {
        return { error: shorten(done.output) || 'the file could not be reached' };
      }
    };
    switch (name) {
      case 'workspace_run': {
        const seconds = Math.min(MAX_SECONDS, Math.max(1, Number(args.timeout_seconds) || DEFAULT_SECONDS));
        const done = await this.#in(copy, ['bash', '--norc', '--noprofile', '-c', String(args.command ?? '')], { seconds });
        return { exitCode: done.code, ...(done.timedOut ? { stopped: `after ${seconds} seconds` } : {}), output: shorten(done.output) };
      }
      case 'workspace_read_file': return files('read', { path: args.path, offset: args.offset, limit: args.limit });
      case 'workspace_write_file': return files('write', { path: args.path, content: args.content });
      case 'workspace_edit_file': return files('edit', { path: args.path, old_text: args.old_text, new_text: args.new_text });
      case 'workspace_list_files': {
        const done = await this.#git(copy, ['ls-files', '-co', '--exclude-standard', '--', String(args.path || '.')]);
        return done.code === 0 ? { files: shorten(done.out) } : { error: shorten(done.output) };
      }
      case 'workspace_search': {
        const done = await this.#git(copy, ['grep', '-nIE', '--untracked', '-e', String(args.pattern ?? ''), '--', String(args.path || '.')]);
        return done.code <= 1 ? { matches: shorten(done.out) } : { error: shorten(done.output) };
      }
      case 'workspace_push': return this.#push(copy, args.message);
      case 'workspace_open_pull_request': return this.#pullRequest(approved, copy, args);
      default: return { error: `no tool named ${name}` };
    }
  }

  async #open(approved, branch) {
    const known = this.open.get(approved);
    if (known) return { ok: true, branch: known.branch, note: 'already open in this job' };
    if (branch !== undefined && branch !== '' && !BRANCH.test(String(branch))) return { error: 'that is not a branch name' };
    const url = `${this.proxy.url}/git/${approved}.git`;
    const head = await this.#spawn(['git', 'ls-remote', '--symref', url, 'HEAD']);
    const main = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(head.out)?.[1];
    if (!main) return { error: `${approved} could not be copied: ${shorten(head.output) || 'it has no default branch'}` };
    if (branch === main) return { error: `${main} is the default branch; leave branch out to start a new one` };
    const dir = `${this.root}/${approved.replace('/', '__')}`;
    const got = await this.#spawn(['git', '-c', 'core.hooksPath=/dev/null', 'clone', '--quiet', '--depth', COPY_DEPTH, '--branch', branch || main, url, dir], { seconds: 900 });
    if (got.code !== 0) {
      await this.#spawn(['rm', '-rf', dir]);
      return { error: `${approved} could not be copied: ${shorten(got.output)}` };
    }
    const copy = { dir, main, branch: branch || this.branch };
    if (!branch) {
      const made = await this.#git(copy, ['switch', '--quiet', '-c', copy.branch]);
      if (made.code !== 0) return { error: shorten(made.output) };
    }
    this.open.set(approved, copy);
    return { ok: true, branch: copy.branch, defaultBranch: main };
  }

  async #push(copy, message) {
    if (typeof message !== 'string' || !message.trim()) return { error: 'a commit message is needed' };
    const added = await this.#git(copy, ['add', '--all']);
    if (added.code !== 0) return { error: shorten(added.output) };
    const clean = (await this.#git(copy, ['diff', '--cached', '--quiet'])).code === 0;
    if (!clean) {
      const done = await this.#git(copy, ['commit', '--quiet', '--file', '-'], { input: message });
      if (done.code !== 0) return { error: shorten(done.output) };
    }
    const repo = [...this.open].find(([, c]) => c === copy)[0];
    const sent = await this.proxy.whilePushing((base) => this.#git(copy, ['push', '--porcelain', `${base}/${repo}.git`, `HEAD:refs/heads/${copy.branch}`], { seconds: 600 }));
    if (sent.code !== 0) return { error: `the push was refused: ${shorten(sent.output)}` };
    const commit = (await this.#git(copy, ['rev-parse', 'HEAD'])).out.trim();
    return { ok: true, branch: copy.branch, commit, ...(clean ? { note: 'there was nothing new to commit' } : {}) };
  }

  #pullRequest(approved, copy, { title, body }) {
    if (typeof title !== 'string' || !title.trim()) return { error: 'a title is needed' };
    const payload = JSON.stringify({ title, body: String(body ?? ''), head: copy.branch, base: copy.main });
    const dest = new URL(`/github/repos/${approved}/pulls`, this.egressUrl);
    return new Promise((resolve) => {
      const req = (dest.protocol === 'https:' ? https : http).request(
        dest,
        { method: 'POST', timeout: 60_000, headers: { 'x-factory-run-token': this.token, 'content-type': 'application/json', accept: 'application/vnd.github+json', 'user-agent': 'factory-workspace', 'content-length': Buffer.byteLength(payload) } },
        (res) => {
          let text = '';
          res.setEncoding('utf8').on('data', (c) => { if (text.length < 1_000_000) text += c; });
          res.on('error', () => resolve({ error: 'the answer was cut short; check whether the pull request is there before trying again' }));
          res.on('end', () => {
            let got = {};
            try { got = JSON.parse(text); } catch { /* said below */ }
            if (res.statusCode === 201) return resolve({ ok: true, number: got.number, url: got.html_url });
            if (res.statusCode === 202) return resolve({ ok: false, waiting: 'a person must approve the pull request before it is opened', approvalId: got.approvalId });
            resolve({ error: `the pull request was refused (${res.statusCode}): ${shorten(String(got.message ?? got.error ?? text), 2000)}` });
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('no answer in time')));
      req.on('error', (err) => resolve({ error: `the pull request may not have been opened: ${err.message}` }));
      req.end(payload);
    });
  }
}
