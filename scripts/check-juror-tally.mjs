#!/usr/bin/env node
/**
 * Evaluates whether a pull request has an APPROVED review on its current head SHA
 * carrying (or followed on the same head SHA by) a valid 3-juror tally with three verdicts (#665).
 */

import { pathToFileURL } from "node:url";

const POSITIVE_VERDICTS = new Set(["APPROVE", "APPROVED", "PASS", "PASSED", "NO FINDINGS", "NO FINDING"]);
const BLOCKING_VERDICTS = new Set(["CHANGES_REQUESTED", "REJECT", "REJECTED", "BLOCK"]);
const ALL_VERDICTS = new Set([
  ...POSITIVE_VERDICTS,
  ...BLOCKING_VERDICTS,
  "KEEP",
  "DROP",
  "ABSTAIN",
]);

const VERDICT_ALT = Array.from(ALL_VERDICTS)
  .sort((a, b) => b.length - a.length)
  .map((v) => v.replace(/\s+/g, "\\s+"))
  .join("|");

// Linear-time anchored juror verdict line matcher (run on markdown bold/underline-stripped segments).
const ANCHORED_JUROR_RE = new RegExp(
  String.raw`\bJuror[\s_-]*([123])\b(?:[ \t]*\([^()\n]{1,120}\))?[ \t]*(?:[:=]|->|—|-)[ \t]*(${VERDICT_ALT})\b`,
  "gi",
);

const HEADER_JUROR_LIST_RE = /\*\*Jurors:\*\*\s*([^\n]+)/i;
const FINDING_CELL_RE = /\bjuror[\s_-]*([123])\b(?:[ \t]*\([^()\n]{1,120}\))?[ \t]*:[ \t]*(keep|drop|abstain)\b/gi;

function compareReviews(a, b) {
  const ta = Date.parse(a?.submitted_at || "") || 0;
  const tb = Date.parse(b?.submitted_at || "") || 0;
  if (ta !== tb) return ta - tb;
  return (Number(a?.id) || 0) - (Number(b?.id) || 0);
}

function normalizeVerdict(raw) {
  return String(raw || "").trim().replace(/\s+/g, " ").toUpperCase();
}

/**
 * Parse juror verdicts (1, 2, 3) from a PR review markdown body.
 * Supports AGY-Rev/Grok-Rev bulleted or `|`-delimited inline tallies
 * and `sdlc-reviewer` verdict tables / "No findings." reports.
 */
export function parseJurorTally(body) {
  const text = typeof body === "string" ? body : "";
  if (!text.trim()) {
    return { valid: false, reason: "empty", jurors: {}, source: "empty" };
  }

  // 1. Structured sdlc-reviewer verdict format (`**Jurors:** ...` + findings table or "No findings.")
  const headerMatch = text.match(HEADER_JUROR_LIST_RE);
  if (headerMatch) {
    const listed = new Set();
    for (const m of headerMatch[1].matchAll(/\bjuror[\s_-]*([123])\b/gi)) {
      listed.add(m[1]);
    }
    if (listed.size === 3) {
      const cells = {};
      for (const m of text.replace(/\*\*|__/g, "").matchAll(FINDING_CELL_RE)) {
        cells[m[1]] = m[2].toLowerCase();
      }
      if (Object.keys(cells).length === 3) {
        return { valid: true, jurors: cells, source: "sdlc-reviewer-table" };
      }
      if (/\bNo findings\./i.test(text)) {
        return {
          valid: true,
          jurors: { 1: "no-findings", 2: "no-findings", 3: "no-findings" },
          source: "sdlc-reviewer-clean",
        };
      }
      return { valid: false, reason: "incomplete_sdlc_table", jurors: cells, source: "sdlc-reviewer-incomplete" };
    }
  }

  // 2. Explicit anchored Juror 1/2/3 verdicts across lines/segments
  const jurors = {};
  for (const rawSegment of text.split(/\n|\|/)) {
    const segment = rawSegment.replace(/\*\*|__/g, "");
    for (const m of segment.matchAll(ANCHORED_JUROR_RE)) {
      const idx = m[1];
      const verdict = normalizeVerdict(m[2]);
      if (!jurors[idx]) {
        jurors[idx] = verdict;
      }
    }
  }

  if (Object.keys(jurors).length !== 3) {
    return { valid: false, reason: "incomplete_juror_count", jurors, source: "incomplete" };
  }

  // Reject all-blocking / majority-blocking tallies disguised under APPROVED
  const values = Object.values(jurors);
  const blockingCount = values.filter((v) => BLOCKING_VERDICTS.has(v)).length;
  if (blockingCount >= 2) {
    return { valid: false, reason: "blocking_tally", jurors, source: "juror-verdicts-blocking" };
  }

  return { valid: true, jurors, source: "juror-verdicts" };
}

/**
 * Evaluate whether `reviews` satisfies #665 for `headSha`.
 */
export function evaluateJurorTally({ headSha, reviews }) {
  if (!headSha || typeof headSha !== "string") {
    return { ok: false, reason: "missing_head_sha", summary: "Missing head SHA." };
  }
  const all = Array.isArray(reviews) ? [...reviews].sort(compareReviews) : [];
  const onHead = all.filter(
    (r) => r && r.commit_id === headSha && String(r.state || "").toUpperCase() !== "DISMISSED",
  );

  // Locate the latest CHANGES_REQUESTED on this head so co-approvals after an approval don't invalidate its tally,
  // while any CHANGES_REQUESTED invalidates earlier approvals/tallies.
  let latestChangesIdx = -1;
  for (let i = onHead.length - 1; i >= 0; i -= 1) {
    if (String(onHead[i].state || "").toUpperCase() === "CHANGES_REQUESTED") {
      latestChangesIdx = i;
      break;
    }
  }

  let firstApprovedAfterChangesIdx = -1;
  for (let i = latestChangesIdx + 1; i < onHead.length; i += 1) {
    if (String(onHead[i].state || "").toUpperCase() === "APPROVED") {
      firstApprovedAfterChangesIdx = i;
      break;
    }
  }

  if (firstApprovedAfterChangesIdx === -1) {
    return {
      ok: false,
      reason: latestChangesIdx !== -1 ? "changes_requested_after_approval" : "no_approval_on_head",
      summary:
        latestChangesIdx !== -1
          ? `Latest CHANGES_REQUESTED on head ${headSha.slice(0, 7)} has not been followed by an APPROVED review.`
          : `No APPROVED review found for current head ${headSha.slice(0, 7)}.`,
    };
  }

  // Must find a valid non-blocking 3-juror tally on an active APPROVED review (or a later review on the SAME head after it).
  for (let i = firstApprovedAfterChangesIdx; i < onHead.length; i += 1) {
    const rev = onHead[i];
    const parsed = parseJurorTally(rev.body);
    if (parsed.valid) {
      return {
        ok: true,
        reason: "valid_tally_on_head",
        reviewId: rev.id ?? null,
        jurors: parsed.jurors,
        source: parsed.source,
        summary: `Verified 3-juror tally (${parsed.source}) on head ${headSha.slice(0, 7)}.`,
      };
    }
  }

  return {
    ok: false,
    reason: "missing_tally_on_approval",
    summary: `APPROVED review(s) on head ${headSha.slice(0, 7)} lack a valid 3-juror tally with three verdicts.`,
  };
}

async function githubRequest(url, token, method = "GET", body = undefined) {
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "agent-factory-juror-tally-check",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub API ${method} ${url} failed (${res.status}): ${text}`);
  }
  return res.json();
}

async function fetchAllReviews({ apiBase, repo, prNumber, token }) {
  const reviews = [];
  for (let page = 1; page <= 20; page += 1) {
    const batch = await githubRequest(
      `${apiBase}/repos/${repo}/pulls/${prNumber}/reviews?per_page=100&page=${page}`,
      token,
    );
    if (!Array.isArray(batch) || batch.length === 0) break;
    reviews.push(...batch);
    if (batch.length < 100) return reviews;
  }
  if (reviews.length === 2000) {
    throw new Error("PR review pagination limit (2000) exceeded; cannot verify all reviews safely");
  }
  return reviews;
}

async function main() {
  const token = process.env.GITHUB_TOKEN;
  const repo = process.env.GITHUB_REPOSITORY;
  const prNumber = process.env.PR_NUMBER;
  const headSha = process.env.HEAD_SHA;
  const apiBase = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
  const updateCheckRun = process.env.UPDATE_CHECK_RUN === "1";

  if (!token || !repo || !prNumber || !headSha) {
    console.error("Missing required env: GITHUB_TOKEN, GITHUB_REPOSITORY, PR_NUMBER, HEAD_SHA");
    process.exit(1);
  }

  const reviews = await fetchAllReviews({ apiBase, repo, prNumber, token });
  const result = evaluateJurorTally({ headSha, reviews });
  console.log(JSON.stringify(result, null, 2));

  if (updateCheckRun) {
    await githubRequest(`${apiBase}/repos/${repo}/check-runs`, token, "POST", {
      name: "juror-tally",
      head_sha: headSha,
      status: "completed",
      conclusion: result.ok ? "success" : "failure",
      output: {
        title: result.ok ? "3-juror tally verified on current head" : "3-juror tally missing or stale",
        summary: result.summary,
      },
    });
  }

  if (!result.ok) {
    console.error(`::error::${result.summary}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
