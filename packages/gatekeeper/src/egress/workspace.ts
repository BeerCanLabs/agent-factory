/**
 * RT10: what an agent with a workspace may do on the GitHub routes. Its admin approved a list of repositories; a copy, a
 * fetch, a push of a branch and a pull request work on those alone, and a push never reaches a repository's default branch.
 * Anything that cannot be read with certainty is refused before a credential is used.
 */
import http from 'node:http';
import https from 'node:https';
import { WORKSPACE_API_ROUTE, WORKSPACE_GIT_ROUTE, workspaceApproves, type WorkspaceSetting } from '@beercanlabs/factory-contract';
import { pinned, type Address } from './dial.js';

/** A push carries the new commits in one request, so it may be larger than an ordinary call. */
export const MAX_PUSH_BYTES = 32 * 1024 * 1024;
/** The names and the default branch come first in a repository's listing; no more of it is read. */
const MAX_LISTING_BYTES = 64 * 1024;
const LISTING_TIMEOUT_MS = 15_000;

const NAME = '([A-Za-z0-9-]+)/([A-Za-z0-9._-]+?)(?:\\.git)?';
const DISCOVER = new RegExp(`^/${NAME}/info/refs\\?service=(git-upload-pack|git-receive-pack)$`);
const EXCHANGE = new RegExp(`^/${NAME}/(git-upload-pack|git-receive-pack)$`);
const PULLS = /^\/repos\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/pulls$/;

export type WorkspaceCall = { ok: true; repository: string; push: boolean } | { ok: false; why: 'not_a_git_path' | 'repository_not_approved' };

/**
 * How the workspace setting reads one call: allowed for its repository, refused, or undefined when the setting says nothing
 * about it and the ordinary rules decide. On a git route it always decides.
 */
export function workspaceCall(setting: WorkspaceSetting | undefined, kind: 'api' | 'git' | undefined, routeId: string, method: string | undefined, rest: string): WorkspaceCall | undefined {
  if (!setting) return undefined;
  const m = (method ?? '').toUpperCase();
  if (kind === 'git' || routeId === WORKSPACE_GIT_ROUTE) {
    const hit = m === 'GET' ? DISCOVER.exec(rest) : m === 'POST' ? EXCHANGE.exec(rest) : null;
    if (!hit) return { ok: false, why: 'not_a_git_path' };
    const repository = `${hit[1]}/${hit[2]}`;
    if (!workspaceApproves(setting, repository)) return { ok: false, why: 'repository_not_approved' };
    return { ok: true, repository, push: m === 'POST' && hit[3] === 'git-receive-pack' };
  }
  const pull = routeId === WORKSPACE_API_ROUTE && m === 'POST' ? PULLS.exec(rest) : null;
  if (pull && workspaceApproves(setting, `${pull[1]}/${pull[2]}`)) return { ok: true, repository: `${pull[1]}/${pull[2]}`, push: false };
  return undefined;
}

export type PushRead = { ok: true; branches: string[] } | { ok: false; why: string };

/** The branches a push names, from the list at the start of its body. Only new or moved branches: no tag, no deletion, no signed push. */
export function readPush(body: Buffer, encoding: unknown): PushRead {
  if (encoding !== undefined && encoding !== 'identity') return { ok: false, why: 'encoded_push' };
  const branches: string[] = [];
  let at = 0;
  for (;;) {
    const size = /^[0-9a-f]{4}$/i.test(body.toString('latin1', at, at + 4)) ? parseInt(body.toString('latin1', at, at + 4), 16) : -1;
    if (size === 0) return { ok: true, branches }; // git first sends an empty list, to ask whether it may push at all
    if (size < 5 || at + size > body.length) return { ok: false, why: 'unreadable_push' };
    const line = body.toString('utf8', at + 4, at + size).split('\0')[0].replace(/\n$/, '');
    at += size;
    if (/^shallow [0-9a-f]{40,64}$/.test(line)) continue;
    const hit = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) (\S+)$/.exec(line);
    if (!hit) return { ok: false, why: 'unreadable_push' };
    if (/^0+$/.test(hit[2])) return { ok: false, why: 'branch_deletion' };
    if (!/^refs\/heads\/[^\s\\~^:?*[]+$/.test(hit[3])) return { ok: false, why: 'not_a_branch' };
    branches.push(hit[3].slice('refs/heads/'.length));
  }
}

/** The default branch a repository's listing names, or undefined when it does not say. */
export function defaultBranchIn(listing: string): string | undefined {
  return /[\0 ]symref=HEAD:refs\/heads\/([^\s\0]+)/.exec(listing)?.[1];
}

/** Asks the repository itself for its default branch, with the credential the push would use. Undefined when it does not say. */
export function defaultBranchOf(upstream: string, repository: string, credentialHeader: Record<string, string>, addresses: Address[]): Promise<string | undefined> {
  const dest = new URL(`${upstream.replace(/\/$/, '')}/${repository}.git/info/refs?service=git-upload-pack`);
  return new Promise((resolve) => {
    const req = (dest.protocol === 'https:' ? https : http).request(
      dest,
      { headers: { ...credentialHeader, 'user-agent': 'git/factory', 'accept-encoding': 'identity', connection: 'close' }, agent: false, lookup: pinned(addresses) },
      (res) => {
        let text = '';
        const done = () => {
          resolve(res.statusCode === 200 ? defaultBranchIn(text) : undefined);
          req.destroy();
        };
        res.on('data', (c: Buffer) => {
          text += c.toString('latin1');
          if (text.length >= MAX_LISTING_BYTES) done();
        });
        res.on('end', done);
        res.on('error', done);
      },
    );
    req.setTimeout(LISTING_TIMEOUT_MS, () => req.destroy());
    req.on('error', () => resolve(undefined));
    req.on('close', () => resolve(undefined));
    req.end();
  });
}
