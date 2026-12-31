/**
 * §6.20 AS7: what GitHub says about one repository when asked as one agent's GitHub App: whether the app is installed on
 * it, and which branch is the default. A public repository can be read by any app, so reading it proves nothing; the
 * installation is asked for first.
 */
import { appJwt, describeCause, GITHUB_CALL_TIMEOUT_MS, githubCause, mintInstallationToken, thrownCause } from './github-app-install.js';
import { githubAppSecretNames } from './github-app-names.js';
import { ownerApp } from './github-app-owners.js';
import { readSecretCached } from './app-setup-providers.js';
import type { FactoryState } from './app.js';

export type RepoCheck = { ok: true; branch: string } | { ok: false; status: number; error: string; message: string };

export async function defaultBranchForAgent(state: FactoryState, agentId: string, repository: string): Promise<RepoCheck> {
  const [owner, name] = repository.split('/');
  const refused = (why: string): RepoCheck => ({ ok: false, status: 422, error: 'repository_not_reachable', message: `${agentId} cannot reach ${repository}: ${why}` });
  const down = (why: string): RepoCheck => {
    console.warn(`[addon-setup] ${agentId} ${repository}: ${why}`);
    return { ok: false, status: 502, error: 'github_unavailable', message: `GitHub could not be asked about ${repository}; nothing was changed, try again` };
  };
  // The key comes first: it says which owners an admin chose for this agent's app.
  const minted = await mintInstallationToken(state, agentId, owner);
  if (!minted.ok) {
    if (minted.error === 'org_not_chosen') return refused(`its GitHub App is not set up for ${owner}`);
    if (minted.error === 'github_app_missing') return refused('it has no GitHub App');
    if (minted.error === 'not_installed') return refused(`its GitHub App is not installed for ${owner}`);
    return down(minted.error);
  }
  try {
    const own = ownerApp(state, agentId, owner);
    const read = (names: ReturnType<typeof githubAppSecretNames>) => Promise.all([readSecretCached(state, names.id), readSecretCached(state, names.privateKey)]);
    let [appId, pem] = own ? await read(githubAppSecretNames(agentId, own.owner)) : [undefined, undefined];
    if (!appId || !pem) [appId, pem] = await read(githubAppSecretNames(agentId));
    if (!appId || !pem) return refused('it has no GitHub App');
    const url = `${(state.githubApiBase ?? 'https://api.github.com').replace(/\/$/, '')}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    const ask = (path: string, key: string) => fetch(`${url}${path}`, { headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(GITHUB_CALL_TIMEOUT_MS) });
    const jwt = appJwt(appId, pem);
    const installed = await ask('/installation', jwt);
    if (installed.status === 404) return refused('its GitHub App is not installed on that repository');
    if (!installed.ok) return down(describeCause(await githubCause(state, installed, [pem, jwt])));
    const repo = await ask('', minted.token);
    if (repo.status === 404) return refused('GitHub knows no such repository');
    if (!repo.ok) return down(describeCause(await githubCause(state, repo, [minted.token])));
    const body = (await repo.json()) as { full_name?: unknown; default_branch?: unknown };
    if (typeof body.full_name !== 'string' || typeof body.default_branch !== 'string') return down('an answer without a name or a default branch');
    if (body.full_name.toLowerCase() !== repository.toLowerCase()) return refused(`it is called ${body.full_name} now`);
    return { ok: true, branch: body.default_branch };
  } catch (err) {
    return down(thrownCause(err));
  }
}
