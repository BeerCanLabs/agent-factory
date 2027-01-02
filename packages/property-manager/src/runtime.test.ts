import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { openMind } from '@beercanlabs/factory-hydrate';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentRecord } from './lifecycle.js';
import { memoryRuntime, skillsHash, imageTagFor, type BuildSkill } from './runtime.js';
import { skillsEnv as awsSkillsEnv } from './aws/codebuild.js';
import { skillsEnv as gcpSkillsEnv } from './gcp/cloudbuild.js';

describe('runtime skills hashing and environment (SK4, A14)', () => {
  const repoSkill: BuildSkill = {
    id: 'test-skill',
    version: '1.0.0',
    repo: 'https://github.com/org/repo',
    path: 'skills/test-skill',
    commit: 'a'.repeat(40),
  };

  const packagedSkill: BuildSkill = {
    id: 'pkg-skill',
    version: '2.0.0',
    repo: 'https://factory.internal/packages',
    path: '.',
    commit: '0'.repeat(40),
    packageHash: 'b'.repeat(64),
  };

  it('preserves backward-compatible skillsEnv output for repository pins', () => {
    const envAws = awsSkillsEnv([repoSkill]);
    const envGcp = gcpSkillsEnv([repoSkill]);
    const expected = JSON.stringify([{
      id: 'test-skill',
      version: '1.0.0',
      repo: 'https://github.com/org/repo',
      path: 'skills/test-skill',
      commit: 'a'.repeat(40),
    }]);
    assert.equal(envAws, expected);
    assert.equal(envGcp, expected);
  });

  it('formats skillsEnv for packaged skills using packageHash', () => {
    const envAws = awsSkillsEnv([packagedSkill]);
    const envGcp = gcpSkillsEnv([packagedSkill]);
    const expected = JSON.stringify([{
      id: 'pkg-skill',
      version: '2.0.0',
      packageHash: 'b'.repeat(64),
    }]);
    assert.equal(envAws, expected);
    assert.equal(envGcp, expected);
  });

  it('skillsHash is stable and unchanged for repository pins', () => {
    const hash1 = skillsHash([repoSkill]);
    const hash2 = skillsHash([repoSkill]);
    assert.equal(hash1, hash2);
    assert.equal(hash1.length, 64);
  });

  it('skillsHash incorporates packageHash for packaged skills', () => {
    const hashPkg = skillsHash([packagedSkill]);
    assert.equal(hashPkg.length, 64);
    assert.notEqual(hashPkg, skillsHash([repoSkill]));
  });

  it('imageTagFor formats tag as <agentId>-<runtimeCommit[:12]>-<skillsHash[:12]>', () => {
    const tag = imageTagFor('my-agent', 'c'.repeat(40), [repoSkill]);
    const expectedHash = skillsHash([repoSkill]).slice(0, 12);
    assert.equal(tag, `my-agent-${'c'.repeat(12)}-${expectedHash}`);
  });
});

describe('AM3 the local runtime writes a notebook back only after reading it', () => {
  const agent = { id: 'local', memoryPrefix: 'local', dir: tmpdir() } as unknown as AgentRecord;
  function setup() {
    const root = mkdtempSync(join(tmpdir(), 'local-runtime-'));
    const store = join(root, 'store');
    mkdirSync(join(store, 'local'), { recursive: true });
    writeFileSync(join(store, 'local', 'note.md'), 'kept');
    return { root, store };
  }

  it('AM3 a failed read fails the start, and a later stop writes nothing', async () => {
    const { root } = setup();
    // An object store that is not there.
    const saved = { endpoint: process.env.GCS_API_ENDPOINT, token: process.env.GOOGLE_OAUTH_ACCESS_TOKEN };
    process.env.GCS_API_ENDPOINT = 'http://127.0.0.1:9';
    process.env.GOOGLE_OAUTH_ACCESS_TOKEN = 't';
    try {
      const rt = memoryRuntime({ store: { root: '', uri: 'gs://bucket' }, ephemeralRoot: join(root, 'work') });
      await assert.rejects(rt.start(agent, {}, { runId: 'r', runEnv: {} }), /mind_unavailable/);
      await rt.stop(agent);
    } finally {
      for (const [k, v] of [['GCS_API_ENDPOINT', saved.endpoint], ['GOOGLE_OAUTH_ACCESS_TOKEN', saved.token]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('AM3 FACTORY_MEMORY=false neither reads nor writes the store', async () => {
    const { root, store } = setup();
    try {
      const rt = memoryRuntime({ store: { root: store }, ephemeralRoot: join(root, 'work') });
      await rt.start(agent, {}, { runId: 'r', runEnv: { FACTORY_MEMORY: 'false' } });
      assert.equal(existsSync(join(root, 'work', 'local', 'note.md')), false);
      await rt.stop(agent);
      assert.deepEqual(readdirSync(join(store, 'local')), ['note.md']);
      await rt.start(agent, {}, { runId: 'r2', runEnv: {} });
      writeFileSync(join(root, 'work', 'local', 'note.md'), 'changed');
      await rt.stop(agent);
      const next = mkdtempSync(join(tmpdir(), 'next-'));
      await openMind({ root: store }, 'local', next);
      assert.equal(readFileSync(join(next, 'note.md'), 'utf8'), 'changed');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
