import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ciJobApproved, ciJobsIssue, ciRepository } from './ci-jobs.js';

const JOB = { repository: 'acme/app', workflow: 'test.yml', ref: 'main' };

describe('RT10: the CI jobs setting', () => {
  it('accepts exact jobs', () => {
    assert.equal(ciJobsIssue([]), undefined);
    assert.equal(ciJobsIssue([JOB, { ...JOB, ref: 'release/1.2' }, { ...JOB, workflow: 'e2e.yaml' }]), undefined);
  });
  it('refuses anything that is not one exact job', () => {
    for (const bad of [
      null, {}, [null], [{}], [{ ...JOB, repository: '*' }], [{ ...JOB, repository: 'acme/*' }], [{ ...JOB, workflow: '123' }], [{ ...JOB, workflow: '../x.yml' }], [{ ...JOB, workflow: 'a/b.yml' }],
      [{ ...JOB, ref: '' }], [{ ...JOB, ref: '*' }], [{ ...JOB, ref: 'agent/*' }], [{ ...JOB, ref: 'a..b' }], [{ ...JOB, ref: '/a' }], [{ repository: 'acme/app', workflow: 'test.yml' }], [{ ...JOB, inputs: {} }], [JOB, { ...JOB, repository: 'Acme/App' }],
    ]) assert.ok(ciJobsIssue(bad), JSON.stringify(bad));
  });
  it('approves the job as written, whatever the case of its repository', () => {
    assert.equal(ciJobApproved([JOB], { ...JOB, repository: 'ACME/App' }), true);
    for (const other of [{ ref: 'dev' }, { ref: 'Main' }, { workflow: 'deploy.yml' }, { repository: 'acme/other' }]) assert.equal(ciJobApproved([JOB], { ...JOB, ...other }), false);
    assert.equal(ciJobApproved(undefined, JOB), false);
    assert.equal(ciRepository([JOB], 'Acme/app'), true);
    assert.equal(ciRepository([], 'acme/app'), false);
  });
});
