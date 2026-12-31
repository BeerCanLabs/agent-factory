// DESIGN_AUTHORITY.md §6.17 (CL1 to CL7): the command-line client and the Factory Manager. The behavior is tested in
// packages/cli; these checks hold the shape: what the CLI may reference, where the manager lives, and that it adds no
// interface of its own.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { files, read, repoRoot } from './support.js';

const cliSource = files('packages/cli/src', (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !/\/testing(-oidc)?\.ts$/.test(f));
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const code = (f: string) => stripComments(read(f));
/** The `/api/v1/...` paths a source file names, with each `${...}` placeholder replaced by \u0001. */
const routes = (f: string): string[] => [...code(f).replace(/\$\{[^}]*\}/g, '\u0001').matchAll(/['"`](\/api\/v1\/[^'"`?]*)/g)].map((m) => m[1]);

describe('§6.17 CL1 sign-in is the person\'s own, verified assertion (A2)', () => {
  it('CL1 the CLI source never reads a factory token or sends an identity header of its own', () => {
    assert.ok(cliSource.length > 0, 'no CLI source found');
    for (const f of cliSource) {
      const src = code(f);
      assert.doesNotMatch(src, /FACTORY_TOKEN|FACTORY_TOKENS|cf-access-authenticated-user-email|x-forwarded-email/i, f);
      assert.doesNotMatch(src, /['"`]authorization['"`]\s*:/i, `${f} sets an Authorization header`);
    }
  });

  it('CL1 the assertion is stored in the macOS Keychain, with the secret passed on stdin', () => {
    const src = code('packages/cli/src/credentials.ts');
    assert.match(src, /find-generic-password/);
    assert.match(src, /\['-i'\]/);
  });
});

describe('§6.17 CL2 the manager is house staff, not a platform service (SV1, L2, L5)', () => {
  it('CL2 the CLI is declared platform tooling and is not a service', () => {
    const types = read('packages/contract/src/services/types.ts');
    assert.match(types, /PLATFORM_TOOL_PACKAGES[\s\S]*?\bcli: 'operator-ui'/);
  });

  it('CL2 the manager is a cartridge under agents/staff and no kernel package names it', () => {
    for (const f of ['cartridge.yaml', 'soul.md', 'agent.py', 'session.py']) {
      assert.ok(existsSync(join(repoRoot, 'agents/staff/factory-manager', f)), `agents/staff/factory-manager/${f}`);
    }
    const kernel = files('packages', (f) => /\.(ts|tsx|json)$/.test(f) && !f.startsWith('packages/cli/') && !f.startsWith('packages/conformance/') && !f.endsWith('package-lock.json') && !f.endsWith('.test.ts'));
    // E5-S9 (#1168): the one-action admission is the control plane's only mention. It names the house-staff id, the route
    // so an admin can admit the manager in one call; the manager's reasoning (soul, tools) stays in
    // the cartridge. The contract file lists the module as owned by its service.
    // Each file names the manager an exact number of times; any added or removed mention fails and must be reviewed here.
    const ADMISSION_MENTIONS: Record<string, number> = {
      'packages/contract/src/services/types.ts': 1, // the owns entry for the module
      'packages/control-plane/src/app.ts': 2, // the import and the route path
      'packages/control-plane/src/route-registry.ts': 2, // the route path and a response field description
      'packages/console/src/api/client.ts': 1, // E5-S10: the console's one call to the admit route (the guide's step ids stay neutral)
      'packages/control-plane/src/readiness.ts': 1, // E6-S5: the import of the id from its admit module (the readiness rows use it under a neutral alias)
      'packages/control-plane/src/factory-manager-admit.ts': 3, // the only file with logic: doc comment (2), the id constant
      'packages/control-plane/src/index.ts': 1, // GAP-413: startup awaits the Manager soul refresh from its admit module
    };
    const mentions = kernel.filter((f) => {
      const n = (read(f).match(/factory-manager/g) ?? []).length;
      return n > 0 && !(f in ADMISSION_MENTIONS && n === ADMISSION_MENTIONS[f]);
    });
    assert.deepEqual(mentions, [], 'a package outside the CLI names the Factory Manager: its reasoning belongs in the cartridge (Donna Test)');
  });

  it('CL2 the manager holds no model-provider or cloud SDK and calls models only through the factory model API (E5)', () => {
    const src = ['agent.py', 'session.py'].map((f) => read(`agents/staff/factory-manager/${f}`)).join('\n');
    assert.doesNotMatch(src, /^\s*(import|from)\s+(boto3|anthropic|openai|google)\b/m);
    assert.match(src, /FACTORY_MODEL_BASE_URL/);
    assert.match(src, /FACTORY_RUN_TOKEN/);
  });
});

describe('§6.17 CL5 the CLI adds no interface', () => {
  // Skill adoption lives in skills.ts (SK3). The CLI's adopt and approve commands call those routes (#519).
  const cp = ['app.ts', 'spend.ts', 'stream.ts', 'skills.ts', 'grants-routes.ts', 'addon-setup.ts'].map((f) => read(`packages/control-plane/src/${f}`)).join('\n');

  it('CL5 every path the CLI names is built from segments the control plane has (a coarse check; tools.test.ts and the e2e test cover the real routes)', () => {
    const missing: string[] = [];
    for (const f of cliSource) {
      for (const m of routes(f)) {
        // Drop `${...}` id segments; what is left is the fixed parts, which must each appear in the control plane.
        const parts = m.split('\u0001').flatMap((p) => p.split('/').filter(Boolean));
        for (const p of parts) if (!cp.includes(p)) missing.push(`${f}: ${m} (${p})`);
      }
    }
    assert.deepEqual(missing, []);
  });

  it('CL5 the CLI opens no socket of its own but the sign-in\'s one-shot loopback listener: it uses fetch and the console\'s reply path', () => {
    for (const f of cliSource.filter((x) => !x.endsWith('/oidc.ts'))) {
      const src = code(f);
      assert.doesNotMatch(src, /node:net|node:http|WebSocket|createServer|listen\(/, f);
    }
    assert.match(code('packages/cli/src/client.ts'), /\/conversation/);
    assert.match(code('packages/cli/src/client.ts'), /\/replies\?after=/);
  });
});

describe('§6.17 CL9 sign-in methods and discovery', () => {
  const oidc = code('packages/cli/src/oidc.ts');

  it('CL9 the OIDC sign-in is PKCE S256 with a state and a nonce, holds no client secret, and listens on loopback only', () => {
    assert.match(oidc, /code_challenge_method: 'S256'/);
    assert.match(oidc, /code_verifier/);
    assert.match(oidc, /state/);
    assert.match(oidc, /nonce/);
    assert.doesNotMatch(oidc, /client_secret/);
    assert.match(oidc, /server\.listen\(port, '127\.0\.0\.1'/);
    assert.match(oidc, /url\.pathname !== '\/callback'/);
  });

  it('CL9 only the OIDC session and the factory-key session (S13) send an Authorization header', () => {
    for (const f of cliSource) {
      const hit = /name: 'authorization'/.test(code(f));
      assert.equal(hit, f.endsWith('/oidc.ts') || f.endsWith('/cli/src/login.ts'), `${f}: an Authorization credential outside the OIDC or factory-key session`);
    }
    assert.match(oidc, /value: `Bearer \$\{s\.token\}`/);
  });

  it('S17 no pre-credential discovery surface remains in auth, cli, or the control plane', () => {
    for (const f of ['packages/auth/src/discovery.ts', 'packages/cli/src/discover.ts']) assert.equal(existsSync(join(repoRoot, f)), false, `${f} is retired (S17)`);
    assert.doesNotMatch(read('packages/control-plane/src/app.ts'), /well-known\/factory-cli/);
  });
});

describe('§6.17 CL6 the CLI never handles a secret (K5, S1)', () => {
  it('CL6 no CLI source calls the Keymaster, credentials, connections or secret routes', () => {
    for (const f of cliSource) {
      for (const m of routes(f)) {
        // S9: `factory keys` may list and revoke the person's own keys (no secret is ever returned); never issue or rotate.
        if (f.endsWith('/cli/src/main.ts') && /^\/api\/v1\/keys(\/\u0001)?$/.test(m)) continue;
        assert.doesNotMatch(m, /keymaster|credentials|connections|secrets?\b|keys\b/i, `${f}: ${m}`);
      }
    }
    assert.doesNotMatch(code('packages/cli/src/main.ts'), /'POST', [`']\/api\/v1\/keys/, 'S9: the CLI never issues or rotates a key');
  });
});

describe('§6.17 CL8 setup and preferences are the person\'s own', () => {
  it('CL8 the settings file is private to its owner and holds no credential', () => {
    const src = code('packages/cli/src/config.ts');
    assert.match(src, /mode:\s*0o600/);
    const shape = src.match(/export type CliConfig = \{[^}]*\}/)?.[0] ?? '';
    assert.match(shape, /instance/, 'the settings type was not found');
    assert.doesNotMatch(shape, /token|secret|password|credential/i, 'a credential field in the saved settings');
  });

  it('CL8 nothing the factory or the manager receives is built from the settings', () => {
    for (const f of ['client.ts', 'manager.ts', 'tools.ts', 'protocol.ts']) {
      assert.doesNotMatch(code(`packages/cli/src/${f}`), /from '\.\/(config|theme|splash)\.js'/, f);
    }
  });

  it('CL8 colour honours NO_COLOR and a non-terminal', () => {
    assert.match(code('packages/cli/src/theme.ts'), /NO_COLOR/);
    assert.match(code('packages/cli/src/theme.ts'), /isTTY/);
  });
});

describe('§6.17 CL11 the CLI works without the manager', () => {
  it('CL11 commands and the manager run a tool in one place, and commands hold no role table or factory call of their own', () => {
    for (const f of ['commands.ts', 'render.ts', 'runner.ts', 'manager.ts']) {
      assert.doesNotMatch(code(`packages/cli/src/${f}`), /\.run\(this\.o\.client|tool\.run\(|client\.request\(|\bfetch\(/, `${f} calls the factory itself`);
    }
    assert.match(code('packages/cli/src/exec.ts'), /tool\.run\(o\.client, call\.arguments\)/);
    assert.match(code('packages/cli/src/manager.ts'), /executeTool\(/);
    assert.match(code('packages/cli/src/runner.ts'), /executeTool\(/);
    assert.match(code('packages/cli/src/runner.ts'), /toolsFor\(/);
    for (const f of ['commands.ts', 'runner.ts', 'render.ts']) {
      assert.doesNotMatch(code(`packages/cli/src/${f}`), /['"](admin|operator|approver|viewer)['"]/, `${f} has its own idea of a role`);
    }
  });

  it('CL11 what reaches the terminal from a command has control characters removed', () => {
    assert.match(code('packages/cli/src/render.ts'), /oneLine|stripControl/);
    assert.match(code('packages/cli/src/runner.ts'), /oneLine|stripControl/);
    assert.match(code('packages/cli/src/conversation.ts'), /\\p\{Cf\}/, 'format and bidirectional characters are removed too');
  });

  it('CL11 a change needs confirmation or --yes, and the confirmation is the one place that decides', () => {
    assert.match(code('packages/cli/src/exec.ts'), /tool\.spec\.mutating[\s\S]{0,300}io\.confirm\(/);
    assert.match(code('packages/cli/src/main.ts'), /add --yes to run it from a script/);
  });
});

describe('§6.17 CL11 / GAP-249: CLI tools unified on @beercanlabs/factory-contract operations catalog', () => {
  it('every CLI tool maps to a valid operation in CLI_OPERATIONS and CONTROL_PLANE_ROUTES with matching privilege and mutating status', async () => {
    const { TOOLS } = await import('@beercanlabs/factory-cli');
    const { CLI_OPERATIONS, CLI_OPERATION_MAP } = await import('@beercanlabs/factory-contract');
    const { CONTROL_PLANE_ROUTES } = await import('@beercanlabs/factory-control-plane/routes');

    assert.ok(TOOLS.length > 0, 'No CLI tools found');
    assert.equal(TOOLS.length, CLI_OPERATIONS.length, 'CLI tools count must match CLI_OPERATIONS count');

    for (const tool of TOOLS) {
      const op = CLI_OPERATION_MAP[tool.spec.name];
      assert.ok(op, `Tool ${tool.spec.name} is not in CLI_OPERATIONS catalog`);
      assert.equal(tool.privilege, op.privilege, `Tool ${tool.spec.name} privilege mismatch`);
      assert.equal(tool.spec.mutating, op.mutating, `Tool ${tool.spec.name} mutating flag mismatch`);
      assert.equal(tool.spec.description, op.description, `Tool ${tool.spec.name} description mismatch`);

      // Match against CONTROL_PLANE_ROUTES
      const cpRoute = CONTROL_PLANE_ROUTES.find(
        (r) => r.method === op.method && (r.pattern === op.pathTemplate || r.operationId === op.name),
      );
      assert.ok(
        cpRoute,
        `Tool ${tool.spec.name} (${op.method} ${op.pathTemplate}) not found in CONTROL_PLANE_ROUTES`,
      );
      if (cpRoute.privilege) {
        const allowedPrivileges = Array.isArray(cpRoute.privilege) ? cpRoute.privilege : [cpRoute.privilege];
        assert.ok(
          allowedPrivileges.includes(op.privilege),
          `Tool ${tool.spec.name} privilege ${op.privilege} not in control plane route privileges [${allowedPrivileges.join(', ')}]`,
        );
      } else {
        assert.ok(cpRoute.exception, `Route for tool ${tool.spec.name} lacks both privilege and exception`);
      }
      assert.equal(
        op.mutating,
        op.method !== 'GET' && op.method !== 'HEAD',
        `Tool ${tool.spec.name} mutating mismatch for method ${op.method}`,
      );
    }
  });

  it('CL6: CLI_OPERATIONS never exposes credentials, keys issuance, or raw secret routes', async () => {
    const { CLI_OPERATIONS } = await import('@beercanlabs/factory-contract');
    for (const op of CLI_OPERATIONS) {
      assert.doesNotMatch(op.pathTemplate, /keymaster|credentials|connections|secrets/i);
      assert.notEqual(`${op.method} ${op.pathTemplate}`, 'POST /api/v1/keys');
    }
  });
});
