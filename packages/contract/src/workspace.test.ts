import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { workspaceApproves, workspaceIssue } from './workspace.js';

describe('RT10: the workspace setting', () => {
  it('accepts approved repositories and package sites', () => {
    assert.equal(workspaceIssue({ repositories: ['acme/app', 'acme/lib.js'], packageSites: ['registry.npmjs.org', '*.pythonhosted.org'] }), undefined);
    assert.equal(workspaceIssue({ repositories: ['acme/app'] }), undefined);
    assert.equal(workspaceIssue({ repositories: [] }), undefined, 'a workspace set up before its first product');
  });
  it('refuses anything it cannot hold an agent to', () => {
    for (const bad of [
      null, [], {}, { packageSites: [] }, { repositories: null }, { repositories: 'acme/app' }, { repositories: ['*'] }, { repositories: ['acme/*'] }, { repositories: ['acme/..'] }, { repositories: ['acme/app.git'] },
      { repositories: ['acme/app', 'Acme/App'] }, { repositories: ['https://github.com/acme/app'] }, { repositories: ['acme/app'], branch: 'main' },
      { repositories: ['acme/app'], packageSites: ['*'] }, { repositories: ['acme/app'], packageSites: ['10.0.0.1/x'] },
      { repositories: ['acme/app'], packageSites: ['codeload.github.com'] }, { repositories: ['acme/app'], packageSites: ['*.github.com'] },
    ]) assert.ok(workspaceIssue(bad), JSON.stringify(bad));
  });
  it('matches a repository whatever its case', () => {
    assert.equal(workspaceApproves({ repositories: ['Acme/App'] }, 'acme/app'), true);
    assert.equal(workspaceApproves({ repositories: ['acme/app'] }, 'acme/other'), false);
    assert.equal(workspaceApproves({ repositories: [] }, 'acme/app'), false, 'empty approves nothing');
    assert.equal(workspaceApproves(undefined, 'acme/app'), false);
  });
});
