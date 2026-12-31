/**
 * §6.20 AS7: what GitHub says about a repository when asked as one agent's GitHub App: whether the app is installed on
 * it, and which branch is the default. A public repository can be read by any app, so reading it proves nothing; the
 * installation is asked for first.
 */
import { isCiRef } from '@beercanlabs/factory-contract';
import { appJwt, describeCause, GITHUB_CALL_TIMEOUT_MS, githubCause, mintInstallationToken, thrownCause } from './github-app-install.js';
import { githubAppSecretNames } from './github-app-names.js';
import { ownerApp } from './github-app-owners.js';
import { readSecretCached } from './app-setup-providers.js';
import type { FactoryState } from './app.js';

export type RepoCheck = { ok: true; branch: string } | { ok: false; status: number; error: string; message: string };
type Access = { token: string; jwt: string; pem: string } | { refused: string } | { down: string };

async function accessOf(state: FactoryState, agentId: string, owner: string): Promise<Access> {
  // The key comes first: it says which owners an admin chose for this agent's app.
  const minted = await mintInstallationToken(state, agentId, owner);
  if (!minted.ok) {
    if (minted.error === 'org_not_chosen') return { refused: `its GitHub App is not set up for ${owner}` };
    if (minted.error === 'github_app_missing') return { refused: 'it has no GitHub App' };
    if (minted.error === 'not_installed') return { refused: `its GitHub App is not installed for ${owner}` };
    return { down: minted.error };
  }
  const own = ownerApp(state, agentId, owner);
  const read = (names: ReturnType<typeof githubAppSecretNames>) => Promise.all([readSecretCached(state, names.id), readSecretCached(state, names.privateKey)]);
  let [appId, pem] = own ? await read(githubAppSecretNames(agentId, own.owner)) : [undefined, undefined];
  if (!appId || !pem) [appId, pem] = await read(githubAppSecretNames(agentId));
  if (!appId || !pem) return { refused: 'it has no GitHub App' };
  return { token: minted.token, jwt: appJwt(appId, pem), pem };
}

/** For one request: it asks for one key for each agent and owner, however many repositories there are. */
export function repositoryChecker(state: FactoryState): (agentId: string, repository: string) => Promise<RepoCheck> {
  const keys = new Map<string, Promise<Access>>();
  return async (agentId, repository) => {
    const [owner, name] = repository.split('/');
    const refused = (why: string, error = 'repository_not_reachable'): RepoCheck => ({ ok: false, status: 422, error, message: `${agentId} cannot ${error === 'repository_not_reachable' ? 'reach' : 'start CI jobs in'} ${repository}: ${why}` });
    const down = (why: string): RepoCheck => {
      console.warn(`[addon-setup] ${agentId} ${repository}: ${why}`);
      return { ok: false, status: 502, error: 'github_unavailable', message: `GitHub gave no usable answer about ${repository} to ${agentId}'s GitHub App. Nothing was changed; try again. If it keeps failing, an admin checks that app's key and GitHub's status` };
    };
    try {
      const key = `${agentId} ${owner.toLowerCase()}`;
      let asked = keys.get(key);
      if (!asked) keys.set(key, (asked = accessOf(state, agentId, owner)));
      const access = await asked;
      if ('refused' in access) return refused(access.refused);
      if ('down' in access) return down(access.down);
      const url = `${(state.githubApiBase ?? 'https://api.github.com').replace(/\/$/, '')}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
      const ask = (path: string, bearer: string) => fetch(`${url}${path}`, { headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${bearer}` }, signal: AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS) });
      const installed = await ask('/installation', access.jwt);
      if (installed.status === 404) return refused('its GitHub App is not installed on that repository');
      if (!installed.ok) return down(describeCause(await githubCause(state, installed, [access.pem, access.jwt])));
      const repo = await ask('', access.token);
      if (repo.status === 404) return refused('GitHub knows no such repository');
      if (!repo.ok) return down(describeCause(await githubCause(state, repo, [access.token])));
      const body = (await repo.json()) as { full_name?: unknown; default_branch?: unknown };
      if (typeof body.full_name !== 'string' || typeof body.default_branch !== 'string') return down('an answer without a name or a default branch');
      if (body.full_name.toLowerCase() !== repository.toLowerCase()) return refused(`it is called ${body.full_name} now`);
      const branch = body.default_branch;
      if (!isCiRef(branch)) return refused(`its default branch is ${branch.slice(0, 200)}, a name a CI job cannot have. Rename the branch, or choose another default branch, on GitHub`, 'default_branch_not_supported');
      return { ok: true, branch };
    } catch (err) {
      return down(thrownCause(err));
    }
  };
}
