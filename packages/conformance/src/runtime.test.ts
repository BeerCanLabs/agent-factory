// DESIGN_AUTHORITY.md §6.18 RT1 and RT2: the shared agent runtime is one fixed program with no extension points.
import { describe, it } from 'node:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { files, read, repoRoot } from './support.js';

const RUNTIME = 'runtimes/agent-runtime';
const sources = () => files(`${RUNTIME}/runtime`, (p) => p.endsWith('.py'));
/** The memory engine is part of the runtime image, so it is held to the same rules. */
const allSources = () => files(RUNTIME, (p) => p.endsWith('.py') && !p.includes('/tests/'));

describe('RT1 one shared runtime runs the loop for an agent from its configuration', () => {
  it('its own tests pass: a configuration alone answers a message, by archetype, with adopted skills, replying where the turn came from', () => {
    const run = spawnSync('python3', ['-m', 'unittest', 'discover', '-s', 'tests'], { cwd: join(repoRoot, RUNTIME), encoding: 'utf8' });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`.slice(-3000));
  });

  it('RT1 reads its soul, memory and skills from the factory, never from a file the agent ships', () => {
    const loop = read(`${RUNTIME}/runtime/loop.py`);
    assert.match(loop, /factory\.config\(\)/);
    const factory = read(`${RUNTIME}/runtime/factory.py`);
    assert.match(factory, /\/agent-config/);
    assert.ok(!sources().some((f) => /cartridge\.yaml|soul\.md/i.test(read(f))), 'no cartridge or soul file is read');
  });

  it('RT1 calls models only through the factory model API: no provider or cloud SDK in the runtime', () => {
    const sdk = /^\s*(?:import|from)\s+(?:boto3|botocore|aiobotocore|anthropic|openai|xai|xai_sdk|vertexai|google\.cloud|google\.genai|google\.generativeai)\b/m;
    assert.deepEqual(sources().filter((f) => sdk.test(read(f))), []);
    assert.equal(read(`${RUNTIME}/requirements.txt`).split('\n').filter((l) => l.trim() && !l.trim().startsWith('#')).length, 0, 'no third-party dependency');
  });
});

describe('RT2 the loop has no extension points', () => {
  it('RT2 only the skill loader loads code, and only from the folder of a skill the factory listed', () => {
    const dynamic = /\b(?:__import__|import_module|exec|eval|entry_points|pkg_resources|runpy|pickle|marshal|subprocess|ctypes)\b|(?<![.\w])compile\s*\(|\bimportlib\b/;
    assert.deepEqual(allSources().filter((f) => !f.endsWith('/skills.py') && dynamic.test(read(f))), [], 'only skills.py may load code');
    const skills = read(`${RUNTIME}/runtime/skills.py`);
    assert.ok(!/\b(?:__import__|import_module|exec|eval|pickle|subprocess)\s*\(/.test(skills), 'the skill loader uses no eval, exec or import_module');
    assert.match(skills, /folder\.resolve\(\) not in target\.parents/, 'a skill entry cannot leave its folder');
  });

  it('RT2 the runtime reads a fixed list of environment variables, by any way of reading them', () => {
    const allowed = new Set([
      'FACTORY_URL', 'FACTORY_RUN_ID', 'FACTORY_RUN_TOKEN', 'FACTORY_MODEL_BASE_URL', 'FACTORY_MODEL', 'DISCORD_BASE_URL', 'BUZZ_BASE_URL',
      'FACTORY_RESULT_FILE', 'MEMORY_DIR', 'SKILLS_DIR',
      'FACTORY_NOTEBOOK_MAX_BYTES', 'FACTORY_NOTEBOOK_MAX_DAYS', 'FACTORY_NOTEBOOK_VOLUMES_DIR', 'FACTORY_VOLUME_REQUESTS_DIR',
      'FACTORY_WORKSPACE_SOCKET', // RT10: where the workspace beside the runtime listens
    ]);
    const used = new Set<string>();
    for (const f of allSources()) {
      const src = read(f);
      assert.ok(!/\bos\.environ\s*(?:\.(?:items|keys|values|copy|update)|\)|$)|\bdict\(\s*(?:os\.)?environ|\bos\.environb\b/m.test(src.replace(/os\.environ(?:\.get)?\(\s*["'][A-Z_]+["']/g, '').replace(/os\.environ\[\s*["'][A-Z_]+["']\s*\]/g, '')) || f.endsWith('/factory.py'), `${f} reads the whole environment`);
      for (const m of src.matchAll(/(?:os\.environ(?:\.get)?|os\.getenv|\bgetenv|\benv\.get)\(\s*["']([A-Z_]+)["']/g)) used.add(m[1]);
      for (const m of src.matchAll(/os\.environ\[\s*["']([A-Z_]+)["']\s*\]/g)) used.add(m[1]);
      for (const m of src.matchAll(/(?:os\.getenv|\bgetenv)\(\s*(?!["'])/g)) assert.fail(`${f}: an environment variable read by a computed name`);
    }
    assert.deepEqual([...used].filter((v) => !allowed.has(v)), []);
    assert.ok(![...used].some((v) => /PLUGIN|HOOK|EXTENSION|MODULE|ENTRY/.test(v)));
  });

  it('RT2 skills are Python only, stated as the current implementation', () => {
    const doc = read('docs/SKILLS.md');
    assert.match(doc, /Skills are Python only/);
    assert.match(doc, /current implementation/);
  });
});

describe('AM3 and AM4: shared runtime rotates notebooks and searches closed volumes without deleting turns', () => {
  it('AM3 and AM4 neither runtime nor starter-python contains prune_conversations, prune_workspace, or DELETE turn statements', () => {
    const memoryDirs = ['runtimes/agent-runtime/memory', 'agents/examples/starter-python/memory'];
    for (const dir of memoryDirs) {
      for (const f of files(dir, (p) => p.endsWith('.py'))) {
        const content = read(f);
        assert.ok(!content.includes('prune_conversations'), `${f} must not contain prune_conversations`);
        assert.ok(!content.includes('prune_workspace'), `${f} must not contain prune_workspace`);
        assert.ok(!/DELETE\s+FROM\s+conversation_turns/i.test(content), `${f} must not delete conversation turns`);
        assert.ok(!/DELETE\s+FROM\s+workspace_turns/i.test(content), `${f} must not delete workspace turns`);
      }
    }
    const agentPy = read('agents/examples/starter-python/agent.py');
    assert.ok(!agentPy.includes('prune_conversations'), 'starter-python agent.py must not contain prune_conversations');
    const mindPy = read('runtimes/agent-runtime/runtime/mind.py');
    assert.ok(!mindPy.includes('prune_conversations'), 'runtime mind.py must not contain prune_conversations');
  });

  it('AM3 and AM4 notebook.py exists and is wired in runtime mind.py', () => {
    assert.ok(files('runtimes/agent-runtime/memory', (p) => p.endsWith('notebook.py')).length > 0, 'notebook.py must exist');
    const mind = read('runtimes/agent-runtime/runtime/mind.py');
    assert.match(mind, /notebook\.init_notebook_tables/, 'mind.py must initialize notebook tables');
    assert.match(mind, /notebook\.should_rotate/, 'mind.py must check should_rotate');
    assert.match(mind, /notebook\.rotate/, 'mind.py must call notebook.rotate');
    assert.match(mind, /notebook\.search_volumes/, 'mind.py must search closed volumes');
  });
});

describe('GAP-247 (TSK-334): Temporal grounding and history guidance for historical whiteboard turns (§6.6 AM2, §6.18 RT1)', () => {
  it('episodic.py, workspace.py, and ephemeral.py format historical user whiteboard turns via format_turn_content with UTC timestamps', () => {
    const memoryDirs = ['runtimes/agent-runtime/memory', 'agents/examples/starter-python/memory'];
    for (const dir of memoryDirs) {
      const ephemeralSrc = read(`${dir}/ephemeral.py`);
      assert.match(ephemeralSrc, /def format_turn_content\(/, `${dir}/ephemeral.py must define format_turn_content`);
      assert.match(ephemeralSrc, /%Y-%m-%d %H:%M UTC/, `${dir}/ephemeral.py must format UTC timestamps`);
      assert.match(ephemeralSrc, /format_turn_content\(/, `${dir}/ephemeral.py load_whiteboard must invoke format_turn_content`);

      const episodicSrc = read(`${dir}/episodic.py`);
      assert.match(episodicSrc, /format_turn_content/, `${dir}/episodic.py must import format_turn_content`);
      assert.match(episodicSrc, /SELECT role, content, timestamp FROM conversation_turns/, `${dir}/episodic.py must select timestamp for whiteboard`);
      assert.match(episodicSrc, /format_turn_content\(role, content, timestamp\)/, `${dir}/episodic.py load_whiteboard must format turns with format_turn_content`);

      const workspaceSrc = read(`${dir}/workspace.py`);
      assert.match(workspaceSrc, /format_turn_content/, `${dir}/workspace.py must import format_turn_content`);
      assert.match(workspaceSrc, /SELECT role, content, timestamp FROM workspace_turns/, `${dir}/workspace.py must select timestamp for whiteboard`);
      assert.match(workspaceSrc, /format_turn_content\(role, content, timestamp\)/, `${dir}/workspace.py load_task_whiteboard must format turns with format_turn_content`);
    }
  });

  it('loop.py system_prompt includes temporal grounding and intermediate tool-call omission guidance', () => {
    const loopSrc = read(`${RUNTIME}/runtime/loop.py`);
    assert.match(
      loopSrc,
      /Earlier user messages in history begin with \[YYYY-MM-DD HH:MM UTC\] showing when they were sent,\s+and intermediate tool calls from completed past turns are omitted: an earlier answer that used tools ends with a line naming them\. Never prefix your own replies with a timestamp\./,
      'loop.py system_prompt must include exact history grounding guidance',
    );
  });
});

