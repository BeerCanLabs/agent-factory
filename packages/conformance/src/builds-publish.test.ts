// DESIGN_AUTHORITY.md §6.8 L4: what an agent build may write, and that a published tag is never written again.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { files, read, repoRoot } from './support.js';

/** Runs push-once.sh with an `aws` that gives `answer`, and a `docker` that records what it was asked. */
function pushOnce(answer: string) {
  const dir = mkdtempSync(join(tmpdir(), 'push-once-'));
  const log = join(dir, 'docker.log');
  writeFileSync(join(dir, 'aws'), `#!/bin/bash\necho "$*" >> ${dir}/aws.log\n${answer}\n`);
  writeFileSync(join(dir, 'docker'), `#!/bin/bash\necho "$*" >> ${log}\n`);
  for (const f of ['aws', 'docker']) chmodSync(join(dir, f), 0o755);
  try {
    const r = spawnSync('bash', [join(repoRoot, 'landing-zones/aws/build-stages/push-once.sh')], {
      env: { PATH: `${dir}:${process.env.PATH}`, ECR_REPO_URI: '123456789012.dkr.ecr.us-example-1.amazonaws.com/factory-dynamic-agents', IMAGE_TAG: 'ada-1' },
    });
    return { code: r.status, pushed: existsSync(log) ? readFileSync(log, 'utf8').trim() : '', asked: readFileSync(join(dir, 'aws.log'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('L4 agent images are published once, to one repository', () => {
  it('L4 a new tag is pushed, a published tag is kept, and an unreadable registry fails the build', () => {
    const fresh = pushOnce('echo "An error occurred (ImageNotFoundException) when calling the DescribeImages operation" >&2; exit 254');
    assert.equal(fresh.code, 0);
    assert.equal(fresh.pushed, 'push 123456789012.dkr.ecr.us-example-1.amazonaws.com/factory-dynamic-agents:ada-1');
    assert.match(fresh.asked, /--registry-id 123456789012 --repository-name factory-dynamic-agents --image-ids imageTag=ada-1/);
    assert.deepEqual({ ...pushOnce('echo "{}"'), asked: '' }, { code: 0, pushed: '', asked: '' });
    assert.deepEqual({ ...pushOnce('echo AccessDeniedException >&2; exit 254'), asked: '' }, { code: 1, pushed: '', asked: '' });
  });

  it('L4 only the once-only step pushes from an AWS build', () => {
    const tf = read('landing-zones/aws/codebuild.tf');
    assert.doesNotMatch(tf, /docker push/);
    assert.match(tf, /build-stages\/push-once\.sh/);
  });

  it('L4 the Google Cloud build account holds no project-wide storage or registry role', () => {
    const roles = files('landing-zones/gcp', (rel) => rel.endsWith('.tf')).flatMap((rel) => [...read(rel).matchAll(/resource "google_project_iam_member" "\w+" \{[\s\S]*?\n\}/g)].map((m) => m[0]));
    const cb = roles.filter((b) => /google_service_account\.cloudbuild\.email/.test(b)).map((b) => /role\s*=\s*"([^"]+)"/.exec(b)?.[1]);
    assert.deepEqual(cb, ['roles/logging.logWriter']);
  });
});
