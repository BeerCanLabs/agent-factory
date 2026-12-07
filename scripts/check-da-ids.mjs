#!/usr/bin/env node
/**
 * DESIGN_AUTHORITY.md GAP/TSK id collision check (#663).
 *
 * A pull request fails when a GAP or TSK row it ADDS to DESIGN_AUTHORITY.md uses an id that is already on main,
 * is duplicated inside the PR, or is also added by another open PR. Editing an existing row (same id removed and
 * re-added, e.g. marking a gap resolved) is a change, not a reservation, so it is never a collision.
 *
 * Between two open PRs claiming one id, the PR with the lower number keeps it (it reserved first); only the later
 * PR fails, so a pair of PRs cannot deadlock each other.
 *
 * Runs as part of `npm run validate` (so CI's existing validate step enforces it). Environment:
 *   PR_NUMBER (or GITHUB_REF=refs/pull/<n>/merge) identifies this PR; GH_TOKEN lets `gh` read the other open PRs.
 *   Without a token the other-PR comparison is skipped with a warning; the main and in-PR checks still run.
 * Usage: node scripts/check-da-ids.mjs [baseRef=origin/main]
 */

import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const DA_PATH = "DESIGN_AUTHORITY.md";
const ROW = /^\| \*\*((?:GAP|TSK)-\d+)\*\*/;

/** Ids of all GAP/TSK rows in a DESIGN_AUTHORITY.md text. */
export function rowIds(text) {
  const ids = [];
  for (const line of String(text).split("\n")) {
    const m = ROW.exec(line);
    if (m) ids.push(m[1]);
  }
  return ids;
}

/** Ids a unified diff of DESIGN_AUTHORITY.md newly adds (a `+` row whose id has no `-` row), with duplicates kept. */
export function addedIds(diffText) {
  const added = [];
  const removed = new Set();
  for (const line of String(diffText).split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    const m = ROW.exec(line.slice(1));
    if (!m) continue;
    if (line[0] === "+") added.push(m[1]);
    else if (line[0] === "-") removed.add(m[1]);
  }
  return added.filter((id) => !removed.has(id));
}

/**
 * @param {{ added: string[], mainIds: Iterable<string>, others: {number:number, added:string[]}[], self?: number }} input
 * @returns {string[]} one human-readable failure per collision
 */
export function findCollisions({ added, mainIds, others, self }) {
  const main = new Set(mainIds);
  const failures = [];
  const seen = new Set();
  for (const id of added) {
    if (seen.has(id)) {
      failures.push(`${id} is added more than once in this pull request`);
      continue;
    }
    seen.add(id);
    if (main.has(id)) failures.push(`${id} already exists on main`);
    for (const o of others) {
      if (o.number === self) continue;
      // The older reservation wins: only a PR with a lower number blocks this one.
      if (self !== undefined && o.number > self) continue;
      if (o.added.includes(id)) failures.push(`${id} is also added by open pull request #${o.number}`);
    }
  }
  return failures;
}

function sh(cmd, args) {
  return execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
}

function main() {
  const baseRef = process.argv[2] ?? "origin/main";
  const refPr = /^refs\/pull\/(\d+)\//.exec(process.env.GITHUB_REF ?? "");
  const self = process.env.PR_NUMBER ? Number(process.env.PR_NUMBER) : refPr ? Number(refPr[1]) : undefined;
  const repo = process.env.GITHUB_REPOSITORY ?? "BeerCanLabs/agent-factory";

  if (process.env.GITHUB_ACTIONS) {
    // CI checks out a shallow merge commit; fetch main so there is something to compare against.
    try {
      sh("git", ["fetch", "--no-tags", "--depth=1", "origin", `${baseRef.replace(/^origin\//, "")}:refs/remotes/${baseRef}`]);
    } catch (e) {
      console.warn(`check-da-ids: could not fetch ${baseRef}, skipping: ${e.message.split("\n")[0]}`);
      return 0;
    }
  }
  // Two-dot diff: rows only on this side are `+`, so rows main gained since this branch forked never count as added.
  const diff = sh("git", ["diff", baseRef, "HEAD", "--", DA_PATH]);
  const added = addedIds(diff);
  if (added.length === 0) {
    console.log("check-da-ids: no GAP/TSK rows added; nothing to check.");
    return 0;
  }
  const mainIds = rowIds(sh("git", ["show", `${baseRef}:${DA_PATH}`]));

  const others = [];
  let list = [];
  try {
    list = JSON.parse(sh("gh", ["pr", "list", "-R", repo, "--state", "open", "--limit", "200", "--json", "number"]));
  } catch (e) {
    console.warn(`check-da-ids: cannot list open pull requests (no gh access?), checking main only: ${e.message.split("\n")[0]}`);
  }
  for (const { number } of list) {
    if (number === self) continue;
    if (self !== undefined && number > self) continue;
    try {
      others.push({ number, added: addedIds(sh("gh", ["pr", "diff", String(number), "-R", repo, "--patch"])) });
    } catch (e) {
      console.warn(`check-da-ids: could not read diff of PR #${number}: ${e.message.split("\n")[0]}`);
    }
  }

  const failures = findCollisions({ added, mainIds, others, self });
  if (failures.length === 0) {
    console.log(`check-da-ids: ${added.join(", ")} are unique against main and open pull requests.`);
    return 0;
  }
  console.error("check-da-ids: Design Authority id collision(s) (DESIGN_AUTHORITY.md §2: reserve fresh ids after fetching main):");
  for (const f of failures) console.error(`  - ${f}`);
  return 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exit(main());
