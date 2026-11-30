/**
 * #523: the secret names of an agent's GitHub Apps, in a module of their own. `github-app-setup.ts` and
 * `github-app-install.ts` both need them, and each imported the other for them or for `invalidateGithubApp`, a circular
 * import. Both still re-export or import these names, so no caller changes.
 */

/**
 * Secret names for an agent's app. Per agent, so two agents never share an app. With an owner (an org or user login),
 * the names of that agent's app for that owner (multi-owner apps); without one, the agent's original app.
 */
export function githubAppSecretNames(agentId: string, owner?: string) {
  const a = `GITHUB_APP_${agentId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const p = owner ? `${a}__OWNER_${owner.toUpperCase().replace(/[^A-Z0-9]/g, '_')}` : a;
  return { id: `${p}_ID`, slug: `${p}_SLUG`, privateKey: `${p}_PRIVATE_KEY`, webhookSecret: `${p}_WEBHOOK_SECRET` };
}

/**
 * The app id and private key are what a minted installation key is signed with. The slug and webhook secret are not.
 * Owner apps use the same two suffixes on their own prefix. Used to decide which credential writes drop minted keys.
 */
export function isGithubAppKeyMaterial(agentId: string, name: string): boolean {
  const base = `GITHUB_APP_${agentId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  if (!name.startsWith(base)) return false;
  const rest = name.slice(base.length);
  return rest === '_ID' || rest === '_PRIVATE_KEY' || /^__OWNER_[A-Z0-9_]+_(ID|PRIVATE_KEY)$/.test(rest);
}
