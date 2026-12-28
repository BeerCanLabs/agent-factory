/**
 * The factory's checks on a registered skill version's code (DESIGN_AUTHORITY.md §6.14 SK1, TSK-054).
 *
 * As a pull request merges only when its required checks pass, a skill version is approved only after the factory has
 * fetched it at its pinned commit, checked its code and run its tests. A `SkillChecker` runs one check and reports a
 * pass or a list of short failures; `skills.ts` starts a check when a version is registered (or an admin re-runs it)
 * and records the outcome with `recordSkillChecks`.
 *
 * The check is two scripts (Python 3.11+, standard library only). `SKILL_CHECK_SCRIPT` reads the skill's folder and never
 * runs it; `SKILL_TEST_SCRIPT` runs the skill's tests and dry run, only after the first has passed, and in a build service
 * only in the test stage, which holds no credential (§6.8 L3). Together they refuse:
 *   - committed secrets (the patterns of `scripts/secret-scan.sh`, K1, S1);
 *   - provider SDK imports or dependencies (boto3, botocore, anthropic, openai, xai, google cloud and model SDKs; E1, E5);
 *   - hard-coded external hosts or URLs in code (skills reach routes through `*_BASE_URL` / `FACTORY_URL`, E1); docs,
 *     docstrings and tests may hold example URLs;
 *   - a `skill.yaml` at that commit that differs from the registered manifest;
 *   - an unsupported language, and failing or missing tests (python: `python -m unittest discover`, plus `pytest` when
 *     a pytest configuration exists);
 *   - a `smoke` with `dryRun: true` whose action does not pass as a dry run.
 *
 * Checkers:
 *   - `codeBuildSkillChecker` (control-plane aws/skill-checker.ts): the `factory-skill-checker` and `factory-skill-tester` CodeBuild projects
 *     (landing-zones/aws/codebuild.tf), which embed these same scripts; a test keeps them identical.
 *   - `localSkillChecker`: clones and runs both scripts on this machine (needs git and python3). Development only: it
 *     refuses to start in a deployed factory.
 *   - `fakeSkillChecker`: for tests.
 * Selection (`skillCheckerFromEnv`, in packages/control-plane/src/skills.ts: it loads the Landlord's CodeBuild checker, which
 * this package must not import): FACTORY_SKILL_CHECKER=codebuild|local|none; by default `codebuild` where agent
 * admission uses CodeBuild (FACTORY_DEPLOY_PROVIDER=aws, or FACTORY_RUNTIME=ecs), otherwise none: versions stay
 * `pending-build` until a checker is configured.
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { extractSkillPackage, type SkillManifest } from '@beercanlabs/factory-contract';
import type { SkillPackageStore } from './package-store.js';

const execFileAsync = promisify(execFile);

/** One skill version to check: the pin and the manifest it was registered with. */
export type SkillCheckRequest = { id: string; version: string; repo: string; path: string; commit: string; packageHash?: string; manifest: SkillManifest };

export type SkillCheckOutcome = { passed: boolean; failures: string[] };

export interface SkillChecker {
  /** Recorded on the version (`checkRun.checker`), so a restarted control plane resumes only its own runs. */
  readonly name: string;
  /** Whether this checker supports checking packaged skills (A14). */
  readonly supportsPackages?: boolean;
  /** Starts a check and returns its run id. Throws when the run cannot be started. */
  start(req: SkillCheckRequest): Promise<string>;
  /**
   * Resolves when the run ends. A run that ended without a result resolves as a failure that says why. `manifest` is the
   * version's registered manifest, which a checker with a separate test stage passes on to it.
   */
  result(runId: string, manifest?: SkillManifest): Promise<SkillCheckOutcome>;
  /**
   * Runs an unregistered package's tests and dry run in the test stage (SK1), and returns a run id for `result`. The
   * caller has already checked the package without running it. Absent: this checker has no test stage for it.
   */
  dryRun?(pkg: { buffer: Buffer; manifest: SkillManifest }): Promise<string>;
}

const MAX_FAILURES = 50;
const MAX_FAILURE_CHARS = 300;

/** Cleans a failure reason for the record: one line, no control characters, bounded. */
export function cleanFailure(s: string): string {
  const one = s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return one.length > MAX_FAILURE_CHARS ? `${one.slice(0, MAX_FAILURE_CHARS - 1)}…` : one;
}

/**
 * Reads the script's result (`{"passed": bool, "failures": [...]}`, optionally prefixed `SKILL_CHECK_RESULT=`). Anything
 * malformed is a failure: a check passes only when it said so.
 */
export function parseSkillCheckResult(text: string | undefined): SkillCheckOutcome {
  const raw = (text ?? '').trim().replace(/^SKILL_CHECK_RESULT=/, '');
  try {
    const parsed = JSON.parse(raw) as { passed?: unknown; failures?: unknown };
    const failures = Array.isArray(parsed.failures) ? parsed.failures.filter((f): f is string => typeof f === 'string').map(cleanFailure).filter(Boolean) : [];
    if (parsed.passed === true && failures.length === 0) return { passed: true, failures: [] };
    return { passed: false, failures: (failures.length ? failures : ['checks: the check reported a failure without a reason']).slice(0, MAX_FAILURES) };
  } catch {
    return { passed: false, failures: ['checks: the check run ended without a readable result (see the check log)'] };
  }
}

/** The pinned registered manifest, as the script reads it (`--manifest-b64` / SKILL_MANIFEST_B64). */
export function manifestB64(manifest: SkillManifest): string {
  return Buffer.from(JSON.stringify(manifest), 'utf8').toString('base64');
}

/** Environment for one check run on a build service (the CodeBuild project reads these names). */
export function skillCheckEnv(req: SkillCheckRequest): Record<string, string> {
  return {
    SKILL_ID: req.id,
    SKILL_VERSION: req.version,
    REPO_URL: req.repo,
    GIT_COMMIT: req.commit,
    SKILL_PATH: req.path,
    SKILL_MANIFEST_B64: manifestB64(req.manifest),
    ...(req.packageHash ? { PACKAGE_HASH: req.packageHash } : {}),
  };
}

/** What a build service provides for the two stages of a skill check (SK1). */
export type SkillCheckStages = {
  name: string;
  supportsPackages: boolean;
  /** Where the stages pass files. The test stage gets a link to its own source, never access to the store. */
  handoff(): { folder(kind: 'skills'): string; readUrl(key: string): Promise<string>; put(key: string, body: Buffer): Promise<void> };
  /** Starts the build that fetches the skill into `folder` and reads it without running it. */
  startRead(req: SkillCheckRequest, folder: string): Promise<string>;
  /** Starts the build that runs the skill, with no credential. */
  startTest(manifest: SkillManifest, sourceUrl: string): Promise<string>;
  /** Follows a build until it ends. */
  outcome(stage: 'read' | 'test', buildId: string): Promise<SkillCheckOutcome>;
};

/**
 * SK1: a skill check as two builds. The verdict is put together here, from a build that ran none of the skill and, only
 * when that one passed, the build that ran its tests: nothing the skill's code writes can undo what the first one found.
 *
 * A run id is `<stage>|<build>|<folder>`, so a restarted control plane can follow a run.
 */
export function stagedSkillChecker(stages: SkillCheckStages): SkillChecker {
  return {
    name: stages.name,
    supportsPackages: stages.supportsPackages,
    async start(req) {
      const folder = stages.handoff().folder('skills');
      return `read|${await stages.startRead(req, folder)}|${folder}`;
    },
    async dryRun({ buffer, manifest }) {
      const handoff = stages.handoff();
      const folder = handoff.folder('skills');
      await handoff.put(`${folder}/source.tar.gz`, buffer);
      return `test|${await stages.startTest(manifest, await handoff.readUrl(`${folder}/source.tar.gz`))}|${folder}`;
    },
    async result(id, manifest) {
      const [stage, build, folder] = id.split('|');
      if ((stage !== 'read' && stage !== 'test') || !build || !folder) {
        return { passed: false, failures: ['checks: this run was started by an earlier version of the factory; re-run the checks'] };
      }
      if (stage === 'test') return stages.outcome('test', build);
      const read = await stages.outcome('read', build);
      if (!read.passed) return read;
      if (!manifest) return { passed: false, failures: ['checks: the registered manifest is missing; re-run the checks'] };
      let test: string;
      try {
        test = await stages.startTest(manifest, await stages.handoff().readUrl(`${folder}/source.tar.gz`));
      } catch (err) {
        return { passed: false, failures: [cleanFailure(`checks: the test stage could not be started: ${err instanceof Error ? err.message : String(err)}`)] };
      }
      return stages.outcome('test', test);
    },
  };
}

/** For tests: every check ends with `outcome(req)` (default: pass). `requests` records what was started. */
export function fakeSkillChecker(
  outcome: (req: SkillCheckRequest) => SkillCheckOutcome | Promise<SkillCheckOutcome> = () => ({ passed: true, failures: [] }),
  opts: { supportsPackages?: boolean } = {},
) {
  const runs = new Map<string, Promise<SkillCheckOutcome>>();
  const requests: Array<SkillCheckRequest & { runId: string }> = [];
  let n = 0;
  const dryRuns: Array<{ manifest: SkillManifest; runId: string }> = [];
  const checker: SkillChecker & { requests: typeof requests; dryRuns: typeof dryRuns } = {
    name: 'fake',
    dryRuns,
    supportsPackages: opts.supportsPackages ?? true,
    requests,
    async start(req) {
      const runId = `fake-${++n}`;
      requests.push({ ...req, runId });
      runs.set(runId, Promise.resolve().then(() => outcome(req)));
      return runId;
    },
    async dryRun({ manifest }) {
      const runId = `fake-${++n}`;
      dryRuns.push({ manifest, runId });
      runs.set(runId, Promise.resolve().then(() => outcome({ id: manifest.id, version: manifest.version, repo: '', path: '.', commit: '', manifest })));
      return runId;
    },
    async result(runId) {
      const run = runs.get(runId);
      if (!run) return { passed: false, failures: [`checks: run ${runId} is unknown to this checker; re-run the checks`] };
      return run;
    },
  };
  return checker;
}

/**
 * Runs the check on this machine: clones the repository, checks out the pinned commit and runs both scripts on
 * the skill's folder. For development only: it runs the skill's tests in the control plane's own environment, so it
 * refuses to start in a deployed factory (SK1, GAP-464): NODE_ENV=production, or any FACTORY_RUNTIME or
 * FACTORY_DEPLOY_PROVIDER. Runs live in memory, so a restart loses them (re-run the checks).
 */
export function localSkillChecker(opts: { python?: string; git?: string; timeoutMs?: number; packageStore?: SkillPackageStore; env?: Record<string, string | undefined> } = {}): SkillChecker {
  const deployment = opts.env ?? process.env;
  if (deployment.NODE_ENV === 'production' || deployment.FACTORY_RUNTIME || deployment.FACTORY_DEPLOY_PROVIDER) {
    throw new Error('the local skill checker is for development only and does not start in a deployed factory (SK1)');
  }
  const runs = new Map<string, Promise<SkillCheckOutcome>>();
  const python = opts.python ?? 'python3';
  const git = opts.git ?? 'git';
  const timeout = opts.timeoutMs ?? 10 * 60_000;
  let n = 0;

  async function runScript(work: string, name: string, text: string, args: string[], env: Record<string, string>): Promise<SkillCheckOutcome> {
    const script = join(work, `${name}.py`);
    const out = join(work, `${name}.json`);
    writeFileSync(script, text, 'utf8');
    try {
      await execFileAsync(python, [script, ...args, '--out', out], { env, timeout, maxBuffer: 16 * 1024 * 1024 });
    } catch (err) {
      return { passed: false, failures: [`checks: the check script did not run (${python}: ${cleanFailure(err instanceof Error ? err.message : String(err)).slice(0, 120)})`] };
    }
    let result: string | undefined;
    try {
      result = readFileSync(out, 'utf8');
    } catch {
      result = undefined;
    }
    return parseSkillCheckResult(result);
  }

  const test = (work: string, dir: string, manifest: SkillManifest, env: Record<string, string>) =>
    runScript(work, 'skill_test', SKILL_TEST_SCRIPT, ['--dir', dir, '--manifest-b64', manifestB64(manifest), '--work', join(work, 'test')], env);

  async function testPackage(buffer: Buffer, manifest: SkillManifest): Promise<SkillCheckOutcome> {
    const work = mkdtempSync(join(tmpdir(), 'skill-test-'));
    try {
      const dir = join(work, 'package');
      const extracted = await extractSkillPackage(buffer, dir);
      if (!extracted.ok) return { passed: false, failures: extracted.issues.map((i) => `package: ${i}`) };
      return await test(work, dir, manifest, { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' });
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  async function check(req: SkillCheckRequest): Promise<SkillCheckOutcome> {
    const work = mkdtempSync(join(tmpdir(), 'skill-check-'));
    const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', GIT_TERMINAL_PROMPT: '0' };
    try {
      const repoDir = join(work, 'repo');
      if (req.packageHash && opts.packageStore) {
        let pkgBuf: Buffer | null;
        try {
          pkgBuf = await opts.packageStore.get(req.packageHash);
        } catch (err: any) {
          return { passed: false, failures: [`source: package store error: ${cleanFailure(err?.message || String(err))}`] };
        }
        if (!pkgBuf) {
          return { passed: false, failures: [`source: package ${req.packageHash} not found in store`] };
        }
        const extracted = await extractSkillPackage(pkgBuf, repoDir);
        if (!extracted.ok) {
          return { passed: false, failures: extracted.issues.map((i) => `package: ${i}`) };
        }
      } else {
        try {
          await execFileAsync(git, ['clone', '--no-checkout', '--quiet', '--', req.repo, repoDir], { env, timeout });
          await execFileAsync(git, ['-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', req.commit], { cwd: repoDir, env, timeout });
          const { stdout } = await execFileAsync(git, ['rev-parse', 'HEAD'], { cwd: repoDir, env, encoding: 'utf8' });
          if (stdout.trim() !== req.commit) throw new Error('checked out a different commit');
        } catch {
          return { passed: false, failures: [`source: could not fetch ${req.repo} at ${req.commit}`] };
        }
      }
      const dir = join(repoDir, req.path);
      const read = await runScript(work, 'skill_check', SKILL_CHECK_SCRIPT, ['--dir', dir, '--manifest-b64', manifestB64(req.manifest)], env);
      return read.passed ? await test(work, dir, req.manifest, env) : read;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  return {
    name: 'local',
    supportsPackages: Boolean(opts.packageStore),
    async start(req) {
      const runId = `local-${process.pid}-${Date.now()}-${++n}`;
      runs.set(runId, check(req));
      return runId;
    },
    async dryRun({ buffer, manifest }) {
      const runId = `local-${process.pid}-${Date.now()}-${++n}`;
      runs.set(runId, testPackage(buffer, manifest));
      return runId;
    },
    async result(runId) {
      const run = runs.get(runId);
      if (!run) return { passed: false, failures: ['checks: the check run was lost when the control plane restarted; re-run the checks'] };
      try {
        return await run;
      } finally {
        runs.delete(runId);
      }
    },
  };
}

/**
 * The check script. Run as `python3 skill_check.py --dir <skill folder> --manifest-b64 <registered manifest> --out
 * <file>`. It prints `SKILL_CHECK_RESULT=<json>` and writes the JSON (at most 1000 characters) to `--out`.
 * landing-zones/aws/codebuild.tf (`factory-skill-checker`) embeds exactly this text; skill-checks.test.ts compares them.
 * Keep it free of backticks, "$" + "{" and "%" + "{" so it embeds unchanged in this template and in Terraform.
 */
export const SKILL_CHECK_SCRIPT = String.raw`
"""Factory checks on one skill version's code, read and never run (DESIGN_AUTHORITY.md 6.14 SK1)."""
import argparse, ast, base64, json, os, re, sys

SKIP_DIRS = {'.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', '.github'}
DOC_EXT = {'.md', '.rst', '.txt', '.adoc'}
CONFIG_EXT = {'.js', '.mjs', '.cjs', '.ts', '.sh', '.json', '.yaml', '.yml', '.cfg', '.ini', '.toml', '.env'}
METADATA_FILES = {'skill.yaml', 'pyproject.toml', 'setup.cfg', 'package.json', 'package-lock.json'}

KNOWN = re.compile(r'github_pat_[A-Za-z0-9_]{20,}|ghp_[A-Za-z0-9]{30,}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-ant-[A-Za-z0-9_-]{20,}|xai-[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|ntn_[A-Za-z0-9]{30,}|secret_[A-Za-z0-9]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----')
GENERIC = re.compile(r'(secret|password|passwd|api_?key|token|client_secret)[A-Za-z0-9_]*["\']?\s*[:=]\s*["\']([A-Za-z0-9_/+=.-]{20,})["\']', re.IGNORECASE)
PLACEHOLDER = re.compile(r'example|EXAMPLE|placeholder|your[-_]|changeme|<[a-z_]+>')

SDK_MODULES = ('boto3', 'botocore', 'aiobotocore', 'aioboto3', 'anthropic', 'openai', 'xai', 'xai_sdk', 'vertexai', 'google.cloud', 'google.genai', 'google.generativeai', 'google.ai.generativelanguage')
SDK_PACKAGES = re.compile(r'^(boto3|botocore|aiobotocore|aioboto3|anthropic|openai|xai|xai-sdk|vertexai|google-genai|google-generativeai|google-ai-generativelanguage|google-cloud(-[a-z0-9-]+)?)$')

URL = re.compile(r'\b(?:https?|wss?|ftp)://([^/\s"\'<>:]+)', re.IGNORECASE)
# GAP-430, TSK-525: namespace identifiers that are names, never fetched (the JSON Schema meta-schema, W3C XML namespaces).
# The whole URI must match, and it must sit where a namespace id goes (after xmlns= or xmlns:x=, or as a $schema
# value), so a call that fetches one of these URIs, or any other path on these hosts, is still a hard-coded host.
NS_URI = re.compile(r'^https?://(?:json-schema\.org/(?:draft-0[0-9]/|draft/[0-9]{4}-[0-9]{2}/)?schema#?|www\.w3\.org/(?:2000/svg|1999/xlink|1999/xhtml|XML/1998/namespace|2000/xmlns/?|1998/Math/MathML))$', re.IGNORECASE)
NS_BEFORE = re.compile(r'(?:\bxmlns(?::[A-Za-z_][A-Za-z0-9_.-]*)?\s*=\s*|[\x22\x27]\$schema[\x22\x27]\s*:\s*)[\x22\x27]$')
URI_AT = re.compile(r'(?:https?|wss?|ftp)://[^\s\x22\x27<>]+', re.IGNORECASE)
HOST = re.compile(r'^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|io|ai|dev|app|gg|co|cloud|xyz|uk|eu)(?::\d+)?(?:/.*)?$', re.IGNORECASE)
IPV4 = re.compile(r'^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::\d+)?(?:/.*)?$')

MAX_FAILURES, MAX_RESULT_CHARS = 20, 1000

def rel_files(root):
    out = []
    for base, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
        for name in sorted(files): out.append(os.path.relpath(os.path.join(base, name), root).replace(os.sep, '/'))
    return out

def read_text(root, rel):
    try:
        with open(os.path.join(root, rel), 'rb') as f: data = f.read()
    except OSError: return None
    return None if b'\0' in data[:8192] else data.decode('utf-8', errors='replace')

def is_vendor(rel): parts = rel.split('/'); return len(parts) > 1 and parts[0] == 'vendor'
def is_doc(rel): parts = rel.split('/'); return os.path.splitext(rel)[1].lower() in DOC_EXT or any(p in ('docs', 'doc', 'examples') for p in parts[:-1])
def is_test(rel):
    if is_vendor(rel): return False
    parts = rel.split('/'); name = parts[-1]
    return any(p in ('test', 'tests', 'testing') for p in parts[:-1]) or name.startswith('test_') or name.endswith('_test.py') or name == 'conftest.py'

def external_host(host):
    h = host.lower().rstrip('.')
    if h in ('localhost', '0.0.0.0') or h.endswith(('.internal', '.local', '.localhost', '.example', '.invalid', '.test')): return False
    if h in ('example.com', 'example.org', 'example.net') or any(h.endswith('.' + z) for z in ('example.com', 'example.org', 'example.net')): return False
    m = IPV4.match(h)
    if m:
        a, b = int(m.group(1)), int(m.group(2))
        return not (a in (0, 10, 127) or (a == 169 and b == 254) or (a == 172 and 16 <= b <= 31) or (a == 192 and b == 168))
    return True

def namespace_uri(text, at):
    m = URI_AT.match(text, at)
    return bool(m) and bool(NS_BEFORE.search(text[max(0, at - 80):at])) and bool(NS_URI.match(m.group(0).rstrip('.,;)]\x7d')))

def url_hosts(text):
    return [m.group(1) for m in URL.finditer(text) if external_host(m.group(1)) and not namespace_uri(text, m.start())]

def hosts_in(text):
    found = url_hosts(text)
    s = text.strip()
    if not found and (HOST.match(s) or IPV4.match(s)) and external_host(s.split('/')[0].split(':')[0]): found.append(s.split('/')[0])
    return found

def check_secrets(root, files, failures):
    for rel in files:
        text = read_text(root, rel)
        if text is None: continue
        for n, line in enumerate(text.splitlines(), 1):
            g = GENERIC.search(line)
            generic = g and re.search(r'[a-z]', g.group(2)) and re.search(r'[0-9]', g.group(2)) and not PLACEHOLDER.search(line)
            if KNOWN.search(line) or generic: failures.append('secrets: %s:%d looks like a hard-coded credential' % (rel, n))

def module_of(node):
    names = []
    if isinstance(node, ast.Import): names = [a.name for a in node.names]
    elif isinstance(node, ast.ImportFrom) and node.module and not node.level: names = [node.module] + [node.module + '.' + a.name for a in node.names]
    elif isinstance(node, ast.Call) and node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
        f = node.func; fname = f.attr if isinstance(f, ast.Attribute) else f.id if isinstance(f, ast.Name) else ''
        if fname in ('__import__', 'import_module'): names = [node.args[0].value]
    return names

def sdk_of(name):
    for m in SDK_MODULES:
        if name == m or name.startswith(m + '.'): return m

def docstring_nodes(tree):
    ids = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.body:
            first = node.body[0]
            if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str): ids.add(id(first.value))
    return ids

def check_python(root, files, failures):
    for rel in files:
        if not rel.endswith('.py'): continue
        text = read_text(root, rel)
        if text is None: continue
        try: tree = ast.parse(text, filename=rel)
        except SyntaxError as e: failures.append('build: %s:%s does not parse as Python (%s)' % (rel, e.lineno, e.msg)); continue
        docs, exempt = docstring_nodes(tree), is_test(rel) or is_doc(rel) or is_vendor(rel)
        for node in ast.walk(tree):
            for name in module_of(node):
                sdk = sdk_of(name)
                if sdk: failures.append('provider SDK: %s:%d imports %s' % (rel, node.lineno, sdk)); break
            if exempt or not isinstance(node, ast.Constant) or not isinstance(node.value, str) or id(node) in docs: continue
            for host in hosts_in(node.value)[:1]: failures.append('hosts: %s:%d hard-codes %s' % (rel, node.lineno, host))

def check_other_hosts(root, files, failures):
    for rel in files:
        name = rel.split('/')[-1]
        if rel.endswith('.py') or name in METADATA_FILES or is_test(rel) or is_doc(rel) or is_vendor(rel): continue
        if os.path.splitext(name)[1].lower() not in CONFIG_EXT: continue
        text = read_text(root, rel)
        if text is None: continue
        for n, line in enumerate(text.splitlines(), 1):
            hosts = url_hosts(line)
            if hosts: failures.append('hosts: %s:%d hard-codes %s' % (rel, n, hosts[0]))

def requirement_name(spec):
    m = re.match(r'\s*([A-Za-z0-9][A-Za-z0-9._-]*)', spec)
    return re.sub(r'[._]+', '-', m.group(1).lower()) if m else None

def check_dependencies(root, files, failures):
    for rel in files:
        name, deps = rel.split('/')[-1], []
        if re.match(r'^requirements.*\.(txt|in)$', name):
            for n, line in enumerate((read_text(root, rel) or '').splitlines(), 1):
                line = line.split('#', 1)[0].strip()
                if line and not line.startswith('-'): deps.append((requirement_name(line), n))
        elif name == 'pyproject.toml':
            try:
                import tomllib
                with open(os.path.join(root, rel), 'rb') as f: data = tomllib.load(f)
            except Exception as e: failures.append('build: %s is not valid TOML (%s)' % (rel, e)); continue
            project = data.get('project', {})
            specs = list(project.get('dependencies', []))
            for group in project.get('optional-dependencies', {}).values(): specs += list(group)
            for group in data.get('dependency-groups', {}).values(): specs += [g for g in group if isinstance(g, str)]
            poetry = data.get('tool', {}).get('poetry', {})
            specs += list(poetry.get('dependencies', {}).keys())
            for group in poetry.get('group', {}).values(): specs += list(group.get('dependencies', {}).keys())
            deps += [(requirement_name(s), 0) for s in specs if isinstance(s, str)]
        for dep, n in deps:
            if dep and SDK_PACKAGES.match(dep):
                failures.append('provider SDK: %s depends on %s' % ('%s:%d' % (rel, n) if n else rel, dep))

def parse_scalar(s):
    s = s.strip()
    if not s: return None
    if s[0] in '"\'' and s[-1] == s[0] and len(s) > 1: return s[1:-1]
    if s.startswith('[') and s.endswith(']'): return [parse_scalar(x) for x in s[1:-1].strip().split(',')] if s[1:-1].strip() else []
    if s.startswith('{') and s.endswith('}'): return dict((k.strip(), parse_scalar(v)) for k, v in (p.split(':', 1) for p in s[1:-1].strip().split(','))) if s[1:-1].strip() else {}
    if s in ('true', 'True'): return True
    if s in ('false', 'False'): return False
    if s in ('null', '~'): return None
    return s

def strip_comment(line):
    out, quote = [], None
    for i, ch in enumerate(line):
        if quote:
            if ch == quote: quote = None
        elif ch in '"\'' and (i == 0 or line[i - 1] in ' \t:[,{'): quote = ch
        elif ch == '#' and (i == 0 or line[i - 1] in ' \t'): break
        out.append(ch)
    return ''.join(out).rstrip()

def mini_yaml(text):
    lines = []
    for raw in text.splitlines():
        line = strip_comment(raw)
        if line.strip() and line.strip() != '---': lines.append((len(line) - len(line.lstrip(' ')), line.strip()))
    pos = [0]
    def block(indent):
        if pos[0] >= len(lines): return None
        if lines[pos[0]][1].startswith('- '):
            out = []
            while pos[0] < len(lines) and lines[pos[0]][0] == indent and lines[pos[0]][1].startswith('-'):
                item = lines[pos[0]][1][1:].strip()
                if re.match(r'^[A-Za-z0-9_-]+:(\s|$)', item): lines[pos[0]] = (indent + 2, item); out.append(block(indent + 2))
                else: pos[0] += 1; out.append(parse_scalar(item))
            return out
        out = {}
        while pos[0] < len(lines) and lines[pos[0]][0] == indent and not lines[pos[0]][1].startswith('- '):
            key, _, rest = lines[pos[0]][1].partition(':'); pos[0] += 1
            if rest.strip(): out[key.strip()] = parse_scalar(rest)
            elif pos[0] < len(lines) and lines[pos[0]][0] > indent: out[key.strip()] = block(lines[pos[0]][0])
            elif pos[0] < len(lines) and lines[pos[0]][0] == indent and lines[pos[0]][1].startswith('- '): out[key.strip()] = block(indent)
            else: out[key.strip()] = None
        return out
    return block(lines[0][0]) if lines else {}

def load_yaml(text):
    if os.environ.get('SKILL_CHECK_NO_PYYAML') != '1':
        try: import yaml; return yaml.safe_load(text)
        except ImportError: pass
    return mini_yaml(text)

def normalize(value):
    if isinstance(value, dict):
        out = dict((k, normalize(v)) for k, v in value.items() if k != 'spec')
        if out.get('visibility') == 'public': del out['visibility']
        return dict((k, v) for k, v in out.items() if v not in (None, [], {}, ''))
    if isinstance(value, list): return [normalize(v) for v in value]
    return value

def diff_keys(a, b, prefix=''):
    keys = []
    for k in sorted(set(a) | set(b)):
        x, y = a.get(k), b.get(k)
        if isinstance(x, dict) and isinstance(y, dict): keys += diff_keys(x, y, prefix + k + '.')
        elif x != y: keys.append(prefix + k)
    return keys

def check_manifest(root, registered, failures):
    path = os.path.join(root, 'skill.yaml')
    if not os.path.isfile(path): failures.append('manifest: no skill.yaml in the skill folder at this commit'); return
    try: found = load_yaml(read_text(root, 'skill.yaml') or '')
    except Exception as e: failures.append('manifest: skill.yaml does not parse (%s)' % str(e).splitlines()[0][:120]); return
    if not isinstance(found, dict): failures.append('manifest: skill.yaml is not a mapping'); return
    keys = diff_keys(normalize(found), normalize(registered))
    if keys: failures.append('manifest: skill.yaml at this commit does not match the registered manifest (%s)' % ', '.join(keys[:8]))

def check_entry(root, entry, failures):
    if entry and not any(os.path.isfile(os.path.join(root, c)) for c in [entry, entry.replace('.', '/') + '.py', os.path.join(entry.replace('.', '/'), '__init__.py')]):
        failures.append('build: entry %s is not a file or module in the skill folder' % entry)

def result(failures):
    shown = failures[:MAX_FAILURES]
    while True:
        more = len(failures) - len(shown)
        items = shown + (['... and %d more (see the check log)' % more] if more else [])
        out = json.dumps({'passed': not failures, 'failures': items}, separators=(',', ':'))
        if len(out) <= MAX_RESULT_CHARS or not shown: return out
        shown = shown[:-1]

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dir', default='.')
    ap.add_argument('--manifest-b64', default=os.environ.get('SKILL_MANIFEST_B64', ''))
    ap.add_argument('--out', default='')
    args = ap.parse_args()
    root, failures = os.path.abspath(args.dir), []
    try: registered = json.loads(base64.b64decode(args.manifest_b64).decode('utf-8')) if args.manifest_b64 else None
    except Exception: registered = None
    if not isinstance(registered, dict): failures.append('manifest: the registered manifest was not passed to the check'); registered = {}
    if not os.path.isdir(root): failures.append('source: the skill folder does not exist at this commit')
    else:
        files, language = rel_files(root), str(registered.get('language', ''))
        check_manifest(root, registered, failures); check_secrets(root, files, failures); check_dependencies(root, files, failures); check_other_hosts(root, files, failures)
        if language == 'python':
            check_entry(root, str(registered.get('entry', '')), failures)
            check_python(root, files, failures)
        else: failures.append('language: %s is not supported by the factory checks yet (supported: python)' % (language or '(none)'))
    out = result(failures)
    for f in failures: print('SKILL CHECK FAILED: ' + f)
    print('SKILL_CHECK_RESULT=' + out)
    if args.out:
        with open(args.out, 'w') as f: f.write(out)

if __name__ == '__main__':
    main()
`.replace(/^\n/, '');

/**
 * The test script: runs the skill's tests, and its smoke action as a dry run when the manifest says `dryRun: true`. Run as
 * `python3 skill_test.py --dir <skill folder> --manifest-b64 <registered manifest> --out <file> [--user <uid>]`, only after
 * `SKILL_CHECK_SCRIPT` has passed and only in the test stage. landing-zones/aws/codebuild.tf (`factory-skill-tester`)
 * embeds exactly this text, under the same rules as the check script.
 */
export const SKILL_TEST_SCRIPT = String.raw`
"""Runs one skill version's tests and dry run (DESIGN_AUTHORITY.md 6.14 SK1), in the test stage only (6.8 L3).
With --user the skill's code runs as that user: it can neither write this program's result nor read its environment."""
import argparse, base64, json, os, re, signal, subprocess, sys, tempfile

SKIP_DIRS = {'.git', 'node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', '.github'}
MAX_FAILURES, MAX_RESULT_CHARS = 20, 1000
TIMEOUT = 600

def rel_files(root):
    out = []
    for base, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
        for name in sorted(files): out.append(os.path.relpath(os.path.join(base, name), root).replace(os.sep, '/'))
    return out

def read_text(root, rel):
    try:
        with open(os.path.join(root, rel), 'rb') as f: data = f.read()
    except OSError: return None
    return None if b'\0' in data[:8192] else data.decode('utf-8', errors='replace')

def has_pytest_config(root, files):
    if 'pytest.ini' in files or any(f.split('/')[-1] == 'conftest.py' for f in files): return True
    return any(name in files and marker in (read_text(root, name) or '') for name, marker in (('pyproject.toml', '[tool.pytest.ini_options]'), ('setup.cfg', '[tool:pytest]'), ('tox.ini', '[pytest]')))

def owned_by(uid):
    for pid in filter(str.isdigit, os.listdir('/proc')):
        try:
            if int(pid) != os.getpid() and os.stat('/proc/' + pid).st_uid == uid: yield int(pid)
        except OSError: pass

class Runner:
    """Starts the skill's code with a small environment, and ends whatever it leaves running."""
    def __init__(self, uid, home):
        self.uid = uid
        self.env = dict((k, v) for k, v in os.environ.items() if k in ('PATH', 'LANG', 'LC_ALL', 'PIP_INDEX_URL', 'SSL_CERT_FILE', 'REQUESTS_CA_BUNDLE', 'HTTPS_PROXY', 'HTTP_PROXY'))
        self.env.update(HOME=home, TMPDIR=home, PYTHONDONTWRITEBYTECODE='1', NO_COLOR='1', PYTHON_COLORS='0', PIP_DISABLE_PIP_VERSION_CHECK='1')

    def give(self, path):
        if self.uid is None: return
        os.lchown(path, self.uid, self.uid)
        for base, dirs, files in os.walk(path):
            for name in dirs + files: os.lchown(os.path.join(base, name), self.uid, self.uid)

    def __call__(self, cmd, cwd, stdin=None, merge=True):
        who = {} if self.uid is None else dict(user=self.uid, group=self.uid, extra_groups=[])
        # Output goes to a file, not a pipe: a process the code leaves behind cannot hold the check open.
        with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as given:
            given.write((stdin or '').encode()); given.seek(0)
            p = subprocess.Popen(cmd, cwd=cwd, env=self.env, stdin=given, stdout=out, stderr=subprocess.STDOUT if merge else None, start_new_session=True, **who)
            try: code = p.wait(TIMEOUT)
            except subprocess.TimeoutExpired: code = -1
            self.end(p)
            size = out.seek(0, 2); out.seek(max(0, size - 200000))
            text = out.read().decode('utf-8', 'replace')
        sys.stdout.write(text); return code, text

    def end(self, p):
        try: os.killpg(p.pid, signal.SIGKILL)
        except OSError: pass
        if self.uid is not None:
            for _ in range(20):
                left = list(owned_by(self.uid))
                for pid in left:
                    try: os.kill(pid, signal.SIGKILL)
                    except OSError: pass
                if not left: break
        p.wait()

def prepare(root, files, venv, run, failures):
    """The interpreter the skill runs in: this one, or a virtual environment with its requirements."""
    reqs, pytest = [f for f in ('requirements.txt', 'requirements-dev.txt', 'requirements-test.txt') if f in files], has_pytest_config(root, files)
    vendor_dir = os.path.join(root, 'vendor')
    if os.path.isdir(vendor_dir): run.env['PYTHONPATH'] = vendor_dir
    if not (reqs or pytest): return sys.executable, pytest
    os.makedirs(venv, exist_ok=True); run.give(venv)
    if run([sys.executable, '-m', 'venv', '--clear', venv], root)[0] != 0: failures.append('build: could not create a virtual environment'); return None, pytest
    python = os.path.join(venv, 'bin', 'python')
    for req in reqs:
        if run([python, '-m', 'pip', 'install', '-q', '-r', req], root)[0] != 0: failures.append('build: pip could not install %s' % req); return None, pytest
    if pytest and run([python, '-m', 'pip', 'install', '-q', 'pytest'], root)[0] != 0: failures.append('build: pip could not install pytest'); return None, pytest
    return python, pytest

def run_tests(root, python, pytest, run, failures):
    code, out = run([python, '-m', 'unittest', 'discover', '-v'], root)
    ran = re.search(r'^Ran (\d+) tests?', out, re.MULTILINE)
    if ran is None or int(ran.group(1)) == 0:
        if not pytest: failures.append('tests: no tests found (unittest discovers test*.py files in importable folders)')
    elif code != 0: failures.append('tests: python -m unittest discover failed (%s)' % summary(out))
    if pytest:
        code, out = run([python, '-m', 'pytest', '-q', '--ignore=vendor'], root)
        if code == 5: failures.append('tests: pytest is configured but collected no tests')
        elif code != 0: failures.append('tests: pytest failed (%s)' % summary(out))

HARNESS = r"""
import importlib.util, json, os, sys, traceback
given = json.load(sys.stdin); real_out = os.fdopen(os.dup(1), 'w'); os.dup2(2, 1)
def say(ok, message, detail=''):
    real_out.write('\n' + json.dumps({'ok': ok, 'message': message, 'detail': str(detail)[-400:]}) + '\n'); real_out.flush(); os._exit(0)
root, entry = os.getcwd(), given['entry']; sys.path.insert(0, root); module = entry.replace('.', '/')
path = next((p for p in (entry, module + '.py', module + '/__init__.py') if os.path.isfile(p)), None)
if path is None: say(False, 'entry %s is not a file or module' % entry)
try:
    spec = importlib.util.spec_from_file_location('skill_entry', os.path.join(root, path), submodule_search_locations=[os.path.join(root, module)] if path.endswith('__init__.py') else None)
    mod = importlib.util.module_from_spec(spec); sys.modules['skill_entry'] = mod; spec.loader.exec_module(mod)
    tools = mod.tools()
except BaseException: say(False, 'the skill could not be loaded', traceback.format_exc())
if not isinstance(tools, list) or not tools or any(not isinstance(t, dict) for t in tools): say(False, 'tools() must return a list of dicts', type(tools).__name__)
missing = [n for n in given['parallel'] if n not in [t.get('name') for t in tools]]
if missing: say(False, 'parallelTools names a tool the skill does not have', ', '.join(missing))
if not given['smoke']: say(True, '')
action = given['action']; wanted = {action, action.replace('-', '_'), action.replace('_', '-')}
tool = next((t for t in tools if t.get('name') in wanted), None)
if tool is None or not callable(tool.get('handler')): say(False, 'smoke action %s is not a tool' % action, 'tools: ' + ', '.join(str(t.get('name')) for t in tools))
try: out = tool['handler'](given['input'], {'dryRun': True, 'smoke': True, 'caller': {}})
except BaseException: say(False, 'the smoke action raised', traceback.format_exc())
say(isinstance(out, str) and not out.startswith('error:'), 'the smoke action did not pass', '' if out is None else out)
"""

def dry_run(root, python, manifest, run, failures):
    smoke = manifest.get('smoke') or {}
    parallel = [str(n) for n in manifest.get('parallelTools') or []]
    if smoke.get('dryRun') is not True and not parallel: return
    given = json.dumps({'smoke': smoke.get('dryRun') is True, 'parallel': parallel, 'entry': str(manifest.get('entry', '')), 'action': str(smoke.get('action', '')), 'input': smoke.get('input') or {}})
    _, out = run([python, '-c', HARNESS], root, given, merge=False)
    try: said = json.loads(out.strip().splitlines()[-1])
    except Exception: said = {}
    if not isinstance(said, dict): said = {}
    if said.get('ok') is not True:
        detail = ' '.join(str(said.get('detail', '')).split())[-160:]
        failures.append('dry run: %s%s' % (str(said.get('message', 'it ended without a result'))[:120], ' (%s)' % detail if detail else ''))

def summary(out):
    for line in reversed(out.strip().splitlines()):
        s = line.strip()
        if s.startswith('FAILED') or ' failed' in s or s.startswith('ERROR'): return s[:120]
    return 'see the check log'

def result(failures):
    shown = failures[:MAX_FAILURES]
    while True:
        more = len(failures) - len(shown)
        items = shown + (['... and %d more (see the check log)' % more] if more else [])
        out = json.dumps({'passed': not failures, 'failures': items}, separators=(',', ':'))
        if len(out) <= MAX_RESULT_CHARS or not shown: return out
        shown = shown[:-1]

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dir', default='.')
    ap.add_argument('--manifest-b64', default=os.environ.get('SKILL_MANIFEST_B64', ''))
    ap.add_argument('--work', default='/tmp/skill-test')
    ap.add_argument('--user', type=int, default=None)
    ap.add_argument('--out', default='')
    args = ap.parse_args()
    root, failures = os.path.abspath(args.dir), []
    try: manifest = json.loads(base64.b64decode(args.manifest_b64).decode('utf-8'))
    except Exception: manifest = None
    if sys.version_info < (3, 11): failures.append('tests: Python 3.11 or later is required (the check ran %d.%d)' % sys.version_info[:2])
    elif not isinstance(manifest, dict): failures.append('manifest: the registered manifest was not passed to the check')
    elif not os.path.isdir(root): failures.append('source: the skill folder does not exist at this commit')
    else:
        home = os.path.join(args.work, 'home'); os.makedirs(home, exist_ok=True)
        run = Runner(args.user, home); run.give(root); run.give(home)
        files = rel_files(root)
        python, pytest = prepare(root, files, os.path.join(home, 'venv'), run, failures)
        if python:
            run_tests(root, python, pytest, run, failures)
            dry_run(root, python, manifest, run, failures)
    out = result(failures)
    for f in failures: print('SKILL CHECK FAILED: ' + f)
    print('SKILL_TEST_RESULT=' + out)
    if args.out:
        with open(args.out, 'w') as f: f.write(out)

if __name__ == '__main__':
    main()
`.replace(/^\n/, '');
