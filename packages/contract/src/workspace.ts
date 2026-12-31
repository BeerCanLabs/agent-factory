/**
 * Workspaces (DESIGN_AUTHORITY.md §6.18 RT10): an admin may give an agent a container with git and build tools. The setting
 * names the repositories its jobs may copy and the sites its builds may download packages from, and nothing else is reached.
 */
export type WorkspaceSetting = {
  /** `owner/name`, as on GitHub. Empty: none, until a product's team brings its own (§6.20 AS7). */
  repositories: string[];
  /** Host names packages may be downloaded from, such as `registry.npmjs.org`. */
  packageSites?: string[];
};

/** Factory routes a workspace uses: git over HTTPS, and the REST API to open a pull request. */
export const WORKSPACE_GIT_ROUTE = 'github-git';
export const WORKSPACE_API_ROUTE = 'github';

export const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const SITE = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?$/;
/** Code comes only from the approved repositories, so the code host is never a package site. */
const CODE_HOST = /(^|\.)github\.com(:\d+)?$/;
const MAX_REPOSITORIES = 50;
const MAX_SITES = 50;

/** What is wrong with a `workspace` setting, or undefined when it is usable. */
export function workspaceIssue(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'workspace must be an object with repositories and packageSites';
  const w = value as Record<string, unknown>;
  for (const k of Object.keys(w)) if (k !== 'repositories' && k !== 'packageSites') return `unknown workspace field ${k}`;
  const repos = w.repositories;
  if (!Array.isArray(repos) || repos.length > MAX_REPOSITORIES) return `workspace.repositories must be a list of at most ${MAX_REPOSITORIES} repositories; an empty list approves none`;
  const badRepo = repos.find((r) => typeof r !== 'string' || !REPOSITORY.test(r) || /\.git$/i.test(r));
  if (badRepo !== undefined) return `workspace.repositories: ${JSON.stringify(String(badRepo).slice(0, 80))} is not valid; use owner/name`;
  if (new Set(repos.map((r) => String(r).toLowerCase())).size !== repos.length) return 'workspace.repositories lists a repository twice';
  const sites = w.packageSites ?? [];
  if (!Array.isArray(sites) || sites.length > MAX_SITES) return `workspace.packageSites must be a list of at most ${MAX_SITES} host names`;
  const badSite = sites.find((s) => typeof s !== 'string' || !SITE.test(s));
  if (badSite !== undefined) return `workspace.packageSites: ${JSON.stringify(String(badSite).slice(0, 80))} is not valid; use a host name such as registry.npmjs.org`;
  const code = sites.find((s) => CODE_HOST.test(String(s)));
  if (code !== undefined) return `workspace.packageSites: ${String(code)} serves code, not packages; approve the repository instead`;
  return undefined;
}

/** True when the setting approves this repository. GitHub ignores case in both parts. */
export function workspaceApproves(setting: WorkspaceSetting | undefined, repository: string): boolean {
  return setting?.repositories.some((r) => r.toLowerCase() === repository.toLowerCase()) ?? false;
}
