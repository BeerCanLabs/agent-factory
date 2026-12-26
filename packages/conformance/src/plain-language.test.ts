/**
 * GAP-435 (TSK-530): the console's banned-terms list catches what each entry names, and passes plain words.
 * The guard that applies it to every console screen is packages/console/src/copy/plain-language.test.tsx.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BANNED_IN_SOURCE, BANNED_ON_SCREEN, RAW_AGENT_STATES, RAW_ERROR_RENDERING, offences, sourceOffences } from './plain-language.ts';

const caught = (what: string, sample: string) => {
  const found = offences('fixture', `<p>${sample}</p>`);
  assert.ok(found.some((f) => f.startsWith(`fixture: ${what} `)), `${what} should catch "${sample}"; found ${JSON.stringify(found)}`);
};

describe('the console banned-terms list', () => {
  it('catches each kind of banned term and names it', () => {
    const samples: Array<[string, string[]]> = [
      ['cloud literal', ['s3://some-bucket/ada/', 'arn:aws:iam::role/x', 'acct.dkr.ecr.region', 'vpc-factory-private', 'factory-gatekeeper-egress:3001']],
      ['cloud account id', ['Account 123456789012']],
      ['cloud claim', ['AWS ECS Fargate', 'EventBridge', 'Secrets Manager', 'SQLite']],
      ['false claim', ['Cryptographically Sealed', 'v0.1.0', 'Last saved: Recently']],
      ['jargon', ['Ledger WORM:', 'Send Turn', 'token burn attribution', '402 Payment Required', 'Held by the gatekeeper-egress',
        // GAP-441: the d17 walkthrough words.
        'Cartridge', 'Cartridge Manifest Specification', 'Validate & Register Cartridge', 'Register Standalone Agent Repository',
        'Zero Plaintext Secret Exposure', 'Dynamic Egress Policy Synthesis', 'Admit and deploy', 'Admit', 'Onboard AI Provider',
        'Admitted Model Catalog', 'available for grant in agent policies via the Factory Model API', 'Upstream Model ID',
        'Quarantine', 'Headroom', 'Input ($/MTok)', 'Agent Spend Attribution & Budget Allocation', 'Monthly Allocation Window',
        'ada via route models', 'Initial Turn Prompt / Input Payload', 'House staff', 'Egress hosts allowed', 'Model route healthy',
        'Front-door certificate and source ranges', 'Link channel ids to factory ids', 'Deploy to Cloud',
        'Provision Cloud Compute & IAM', 'shared runtime', 'credentials ok', 'Paused and cut off']],
      ['engineering word', ['the house-staff cartridge', 'not admitted', 'quarantined', 'headroom', 'agents.read runs.read', 'spend.read', 'registry.budget.set']],
      ['unreported fact', ['Perimeter Isolation', 'No Public IPs', 'Active Containers', 'Cold / Sleeping', 'allocated budget', 'Persistence', 'Department', 'Pending Verify']],
      ['section sign', ['(§6.9 M5)']],
      ['rule id', ['E9 Hold', 'SK2', 'CL3', 'SV1', 'X1207']],
      ['gap id', ['GAP-070']],
      ['task id', ['TSK-067']],
      ['issue number', ['not built (#974)', 'see #1234']],
      ['persona name', ['Office of the Keymaster', 'the Bouncer', 'Personal BYOM', 'Treasurer']],
      // GAP-448: the d17 round 2 rerun words (issue 1398).
      ['unclear phrase', ['The policy grants no explicit model list', 'failback slots', '1st failback', 'treats everyone as unprivileged',
        'the agent answers only callers it recognises', 'Factory helpers have no budget.', 'Show exact request']],
      ['technical text', ['test-small · OpenAI API', 'grok-4.6 · xAI API', 'POST /v1/messages', 'GET /gmail/v1/users/me']],
      // GAP-452: the d17 round 3 walkthrough words (issue 1408).
      ['unclear words', ['Complete unified view of all factory agents and system actors.', 'standard program', 'Advanced: register from code',
        'Saved at 12:00. Recorded as a new configuration version.', 'can change everything, and approve anything except a hold that names other people',
        'signed in with an API key', 'Paused, no outside access', 'Edit Pricing', 'Factory Default Model', 'No monthly budget set',
        'Vendor']],
      // GAP-455: the d17 round 4 walkthrough words (issue 1414).
      ['last words', ['Logins ready', 'Ada added (Setting up)', 'Activity log: Not checked yet', 'Ada was woken with it',
        'Decided shows it as Approved, not sent yet until it is sent.', 'Wake', 'Confirm Wake', 'Awakening...',
        'Only an admin or an operator can wake Factory Manager.', "Only an admin, an operator or Ada's owner can wake Ada.",
        'Held by the factory: nothing here has been sent.', '$5.00 left in the past 24 hours', 'Allowed outside websites: the factory does not check this yet',
        'ACTIVE MODEL', 'Active Model']],
      // GAP-459: the d17 round 4 rerun words (issue 1419).
      ['round 5 words', ['allows only what an admin granted; it never holds the real keys', 'Show test fixtures (2)', 'made in the console',
        'Connect Slack, Discord or Buzz', 'Set up Slack, Discord or Buzz later if you want those channels.', 'Budget (USD), needed to work']],
      ['old state word', ['Asleep', 'Asleep (costs nothing)', '1 asleep (costs nothing)', 'It is ready when its state shows Asleep.']],
      ['version label', ['Ada v1.0.0']],
      ['raw agent state', ['RUNNING', 'SLEEPING', 'PENDING_DEPLOY']],
      ['old menu name', ['FinOps & Pricing', 'Fleet Command']],
    ];
    for (const [what, list] of samples) for (const s of list) caught(what, s);
    assert.deepEqual(
      [...new Set(BANNED_ON_SCREEN.map(([w]) => w))].sort(),
      samples.map(([w]) => w).sort(),
      'every entry has a sample here',
    );
  });

  it('passes plain words, Chuck Finley\'s job and ordinary numbers', () => {
    assert.deepEqual(offences('fixture', '<p title="Working">Ready, idle · Ready, idle (costs nothing) · Provider · $0.00 spent today · $5.00 left today · The day resets at midnight UTC. · Setting up the factory is an admin\'s job. · Activity log · not checked for changes · Start now · AI model · Approved, waiting to send · Agents · S3 · 12 KB · Chuck Finley, Cloud FinOps · Connect a chat app: Slack, Discord or Buzz · Show built-in test agents (2) · Built here · Budget (USD) · 2026-12-23 · $1,234,567,890.12 · Agent settings file (cartridge.yaml) · Turn on · Stop this agent\'s spending · per million tokens · Factory helpers · From Ada, through LinkedIn · test-small, from OpenAI · Drafted by Ada · Now · Technical details · Post this · Get it</p>'), []);
  });

  it('finds a cloud literal in an attribute a person does not read, and names the screen', () => {
    assert.deepEqual(offences('Agents', '<a href="s3://b/ada/">memory</a>').map((f) => f.split(' "')[0]), ['Agents: cloud literal']);
  });

  it('covers every stored agent state', () => {
    for (const s of RAW_AGENT_STATES) caught('raw agent state', s);
  });

  it('the source list is the subset that is never code, and the raw-error patterns catch alert and err.message', () => {
    assert.deepEqual(BANNED_IN_SOURCE.map(([w]) => w), ['false claim', 'jargon', 'section sign', 'gap id', 'task id', 'issue number', 'persona name', 'unclear phrase', 'unclear words', 'last words', 'round 5 words', 'old state word']);
    assert.ok(RAW_ERROR_RENDERING.alert.test('alert("done")') && RAW_ERROR_RENDERING.alert.test('window.alert(x)'));
    assert.ok(!RAW_ERROR_RENDERING.alert.test('showAlert(x)') && !RAW_ERROR_RENDERING.alert.test('role.alert(x)'));
    assert.ok(RAW_ERROR_RENDERING.message.test('setError(`Failed: ${err.message}`)') && RAW_ERROR_RENDERING.message.test('{this.state.error.message}'));
    assert.ok(!RAW_ERROR_RENDERING.message.test('{inc.message}'));
  });

  it('GAP-448: a banned phrase in a console source line is reported with its file and line; a comment is not', () => {
    const src = "// failback is a comment\nconst a = 1;\n<p>Model permissions and failback slots</p>\n/* treats everyone as unprivileged */";
    assert.deepEqual(sourceOffences('components/X.tsx', src), ['components/X.tsx:3: unclear phrase "failback"']);
  });

  it('GAP-452: "Asleep" as a state in a console source line is reported with its file and line', () => {
    const src = "// Asleep in a comment is fine\nexport const LABEL = { SLEEPING: 'Asleep' };";
    assert.deepEqual(sourceOffences('copy/plain-state.ts', src), ['copy/plain-state.ts:2: old state word "Asleep"']);
  });
});
