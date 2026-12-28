import assert from "node:assert/strict";
import test from "node:test";
import { evaluateJurorTally, parseJurorTally } from "./check-juror-tally.mjs";

const HEAD_A = "aaaa1111bbbb2222cccc3333dddd4444eeee5555";
const HEAD_B = "99991111bbbb2222cccc3333dddd4444eeee0000";
const REVIEWER = { author_association: "MEMBER", user: { login: "reviewer", type: "User" } };

const AGY_TALLY = `### AGY-Rev Review
- **Juror 1 (Auth & security):** **APPROVE**
- **Juror 2 (Core logic & bounds):** **APPROVE**
- **Juror 3 (Tests & DA scope):** **APPROVE**`;

const INLINE_TALLY = "**Juror 1 (Auth):** **APPROVE** | **Juror 2 (Core):** **APPROVE** | **Juror 3 (Tests):** **APPROVE**";

const BLOCKING_TALLY = `### Mixed Tally
- **Juror 1:** **REJECT**
- **Juror 2:** **REJECT**
- **Juror 3:** **APPROVE**`;

const SDLC_TABLE_TALLY = `## Review round 1 — PR #10

**Reviewed head:** \`${HEAD_B}\`

**Reviewer:** rev-bcl · **Coder:** cody-bcl

**Jurors:** juror-1 (claude-opus-4-6), juror-2 (gemini-3-pro), juror-3 (grok-4)

| ID | Severity | Where | Finding | Votes | Decision |
|---|---|---|---|---|---|
| F1 | nit | \`a.ts:1\` | Nit | juror-1 (claude-opus-4-6): drop<br>juror-2 (gemini-3-pro): drop<br>juror-3 (grok-4): abstain | dropped (0/3) |`;

const SDLC_CLEAN_TALLY = `## Review round 2 — PR #10

**Jurors:** juror-1 (claude-opus-4-6), juror-2 (gemini-3-pro), juror-3 (grok-4)

No findings.`;

test("AC3: passes when APPROVED review on current head includes 3-juror tally", () => {
  const res = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [
      { id: 1, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: AGY_TALLY },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.reason, "valid_tally_on_head");
  assert.deepEqual(res.jurors, { 1: "APPROVE", 2: "APPROVE", 3: "APPROVE" });
});

test("AC3: passes with pipe-delimited bold inline tally and bolded sdlc-reviewer verdict cells", () => {
  const inline = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [{ id: 1, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: INLINE_TALLY }],
  });
  assert.equal(inline.ok, true);

  const boldTable = parseJurorTally(
    `**Jurors:** juror-1 (a), juror-2 (b), juror-3 (c)\njuror-1 (a): **drop**<br>juror-2 (b): **drop**<br>juror-3 (c): **abstain**`,
  );
  assert.equal(boldTable.valid, true);
});

test("AC3: passes with sdlc-reviewer verdict table and clean 'No findings.' tallies", () => {
  const resTable = evaluateJurorTally({
    headSha: HEAD_B,
    reviews: [
      { id: 2, ...REVIEWER, state: "APPROVED", commit_id: HEAD_B, submitted_at: "2026-11-29T10:05:00Z", body: SDLC_TABLE_TALLY },
    ],
  });
  assert.equal(resTable.ok, true);
  assert.equal(resTable.source, "sdlc-reviewer-table");

  const resClean = evaluateJurorTally({
    headSha: HEAD_B,
    reviews: [
      { id: 3, ...REVIEWER, state: "APPROVED", commit_id: HEAD_B, submitted_at: "2026-11-29T10:06:00Z", body: SDLC_CLEAN_TALLY },
    ],
  });
  assert.equal(resClean.ok, true);
  assert.equal(resClean.source, "sdlc-reviewer-clean");
});

// Body produced by sdlc-reviewer render() for a confirmation vote whose third juror
// fell back off claude-haiku-5-5 (agent-factory #749). Every cell is keep/drop/abstain.
const SDLC_CONFIRMATION_FALLBACK = `## Review round 2 — PR #738

**Result:** Clean: nothing kept, ready to merge. Send-backs: 0 of 3.

**Reviewed head:** \`${HEAD_B}\`

**Required checks:** all green on the reviewed head. Labeled \`ready-to-merge\`.

**Reviewer:** SDLC PR Reviewer · **Coder:** SDLC Coder

**Jurors:** juror-1 (grok-4.7-grok-sub), juror-2 (gpt-oss-20b), juror-3 (gpt-oss-20b; fallback from claude-haiku-5-5, same-vendor fallback per #583 Rule 5, worker exited 1)

| ID | Severity | Where | Finding | Votes | Decision |
|---|---|---|---|---|---|
| F0 | bug | \`packages/control-plane/package.json:1\` | Confirmation vote: the reviewer found no blocker or bug in this PR. | juror-1 (grok-4.7-grok-sub): drop<br>juror-2 (gpt-oss-20b): drop<br>juror-3 (gpt-oss-20b): drop | dropped (0/3) |
`;

test("a rendered confirmation review with a named fallback juror parses as three real votes", () => {
  const parsed = parseJurorTally(SDLC_CONFIRMATION_FALLBACK);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.source, "sdlc-reviewer-table");
  assert.deepEqual(parsed.jurors, { 1: "drop", 2: "drop", 3: "drop" });

  const res = evaluateJurorTally({
    headSha: HEAD_B,
    reviews: [
      { id: 4, ...REVIEWER, state: "APPROVED", commit_id: HEAD_B, submitted_at: "2026-11-30T08:13:05Z", body: SDLC_CONFIRMATION_FALLBACK },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.reason, "valid_tally_on_head");

  const blank = SDLC_CONFIRMATION_FALLBACK.replace("juror-3 (gpt-oss-20b): drop", "juror-3 (claude-haiku-5-5): —");
  const missing = parseJurorTally(blank);
  assert.equal(missing.valid, false);
  assert.equal(missing.reason, "incomplete_sdlc_table");
});

test("AC1/AC4: fails when APPROVED review on current head has no 3-juror tally", () => {
  const res = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [
      { id: 10, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: "LGTM!" },
    ],
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "missing_tally_on_approval");
});

test("passes when a maintainer co-approval without tally follows APPROVED + 3-juror tally on same head", () => {
  const res = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [
      { id: 10, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: AGY_TALLY },
      { id: 11, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:05:00Z", body: "LGTM" },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.reviewId, 10);
});

test("AC1: passes when a later review on the SAME head provides the 3-juror tally", () => {
  const res = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [
      { id: 10, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: "LGTM!" },
      { id: 11, ...REVIEWER, state: "COMMENTED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:02:00Z", body: AGY_TALLY },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.reviewId, 11);
});

test("AC2: fails when only 3-juror tally is on an earlier CHANGES_REQUESTED review", () => {
  const res = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [
      { id: 20, ...REVIEWER, state: "CHANGES_REQUESTED", commit_id: HEAD_A, submitted_at: "2026-11-29T09:50:00Z", body: AGY_TALLY },
      { id: 21, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: "Looks good now." },
    ],
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "missing_tally_on_approval");
});

test("AC2: fails when only 3-juror tally is on an earlier commit SHA", () => {
  const res = evaluateJurorTally({
    headSha: HEAD_B,
    reviews: [
      { id: 30, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T09:40:00Z", body: AGY_TALLY },
      { id: 31, ...REVIEWER, state: "APPROVED", commit_id: HEAD_B, submitted_at: "2026-11-29T10:00:00Z", body: "Re-approved." },
    ],
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "missing_tally_on_approval");
});

test("fails when a CHANGES_REQUESTED review follows APPROVED on the same head, and ignores DISMISSED", () => {
  const blocked = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [
      { id: 40, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: AGY_TALLY },
      { id: 41, ...REVIEWER, state: "CHANGES_REQUESTED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:05:00Z", body: "Wait." },
    ],
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "changes_requested_after_approval");

  const dismissedCr = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [
      { id: 42, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: AGY_TALLY },
      { id: 43, ...REVIEWER, state: "DISMISSED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:05:00Z", body: "Old hold" },
    ],
  });
  assert.equal(dismissedCr.ok, true);

  const dismissedApproved = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [{ id: 44, ...REVIEWER, state: "DISMISSED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: AGY_TALLY }],
  });
  assert.equal(dismissedApproved.ok, false);
  assert.equal(dismissedApproved.reason, "no_approval_on_head");
});

test("rejects missing headSha, empty/unsorted reviews tie-breaking, prose mentions, and blocking tallies", () => {
  assert.equal(evaluateJurorTally({ headSha: "", reviews: [] }).reason, "missing_head_sha");
  assert.equal(evaluateJurorTally({ headSha: HEAD_A, reviews: [] }).reason, "no_approval_on_head");

  // Unsorted input with equal timestamp: higher id wins so later CHANGES_REQUESTED blocks earlier APPROVED
  const tie = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [
      { id: 52, ...REVIEWER, state: "CHANGES_REQUESTED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: "No" },
      { id: 51, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: AGY_TALLY },
    ],
  });
  assert.equal(tie.ok, false);
  assert.equal(tie.reason, "changes_requested_after_approval");

  const prose = parseJurorTally(
    "Juror 1 checked the code block\nJuror 2 didn't pass earlier\nJuror 3 suggested we drop this",
  );
  assert.equal(prose.valid, false);

  const blocking = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [{ id: 60, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: BLOCKING_TALLY }],
  });
  assert.equal(blocking.ok, false);
  assert.equal(blocking.reason, "missing_tally_on_approval");
});

test("rejects partial 2-juror tally or duplicate juror labels", () => {
  const partial = parseJurorTally("- **Juror 1:** **APPROVE**\n- **Juror 2:** **APPROVE**");
  assert.equal(partial.valid, false);

  const dupes = parseJurorTally("- **Juror 1:** **APPROVE**\n- **Juror 1:** **APPROVE**\n- **Juror 1:** **APPROVE**");
  assert.equal(dupes.valid, false);
});

test("ignores PENDING reviews and restricts follow-up COMMENTED tallies to trusted non-authors", () => {
  const pendingApproval = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [{ id: 70, ...REVIEWER, state: "PENDING", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: AGY_TALLY }],
  });
  assert.equal(pendingApproval.ok, false);
  assert.equal(pendingApproval.reason, "no_approval_on_head");

  const missingMetadata = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [{ id: 69, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: AGY_TALLY }],
  });
  assert.equal(missingMetadata.ok, false);
  assert.equal(missingMetadata.reason, "no_approval_on_head");

  const prAuthorFollowup = evaluateJurorTally({
    headSha: HEAD_A,
    prAuthor: "alice",
    reviews: [
      { id: 71, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: "LGTM" },
      {
        id: 72,
        state: "COMMENTED",
        commit_id: HEAD_A,
        submitted_at: "2026-11-29T10:01:00Z",
        author_association: "MEMBER",
        user: { login: "alice", type: "User" },
        body: AGY_TALLY,
      },
    ],
  });
  assert.equal(prAuthorFollowup.ok, false);
  assert.equal(prAuthorFollowup.reason, "missing_tally_on_approval");

  const untrustedFollowup = evaluateJurorTally({
    headSha: HEAD_A,
    prAuthor: "alice",
    reviews: [
      { id: 73, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: "LGTM" },
      {
        id: 74,
        state: "COMMENTED",
        commit_id: HEAD_A,
        submitted_at: "2026-11-29T10:01:00Z",
        author_association: "NONE",
        user: { login: "stranger", type: "User" },
        body: AGY_TALLY,
      },
    ],
  });
  assert.equal(untrustedFollowup.ok, false);
  assert.equal(untrustedFollowup.reason, "missing_tally_on_approval");

  const botFollowup = evaluateJurorTally({
    headSha: HEAD_A,
    prAuthor: "alice",
    reviews: [
      { id: 75, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: "LGTM" },
      {
        id: 76,
        state: "COMMENTED",
        commit_id: HEAD_A,
        submitted_at: "2026-11-29T10:01:00Z",
        author_association: "NONE",
        user: { login: "agy-rev[bot]", type: "Bot" },
        body: AGY_TALLY,
      },
    ],
  });
  assert.equal(botFollowup.ok, true);

  const untrustedApproval = evaluateJurorTally({
    headSha: HEAD_A,
    prAuthor: "alice",
    reviews: [
      {
        id: 79,
        state: "APPROVED",
        commit_id: HEAD_A,
        submitted_at: "2026-11-29T10:00:00Z",
        author_association: "NONE",
        user: { login: "stranger", type: "User" },
        body: AGY_TALLY,
      },
    ],
  });
  assert.equal(untrustedApproval.ok, false);
  assert.equal(untrustedApproval.reason, "no_approval_on_head");

  const botPrAuthorFollowup = evaluateJurorTally({
    headSha: HEAD_A,
    prAuthor: "agy-cody[bot]",
    reviews: [
      {
        id: 80,
        state: "APPROVED",
        commit_id: HEAD_A,
        submitted_at: "2026-11-29T10:00:00Z",
        author_association: "MEMBER",
        user: { login: "reviewer", type: "User" },
        body: "LGTM",
      },
      {
        id: 81,
        state: "COMMENTED",
        commit_id: HEAD_A,
        submitted_at: "2026-11-29T10:01:00Z",
        author_association: "NONE",
        user: { login: "agy-cody[bot]", type: "Bot" },
        body: AGY_TALLY,
      },
    ],
  });
  assert.equal(botPrAuthorFollowup.ok, false);
  assert.equal(botPrAuthorFollowup.reason, "missing_tally_on_approval");

  const memberFollowup = evaluateJurorTally({
    headSha: HEAD_A,
    prAuthor: "alice",
    reviews: [
      { id: 77, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: "LGTM" },
      {
        id: 78,
        state: "COMMENTED",
        commit_id: HEAD_A,
        submitted_at: "2026-11-29T10:01:00Z",
        author_association: "MEMBER",
        user: { login: "reviewer", type: "User" },
        body: AGY_TALLY,
      },
    ],
  });
  assert.equal(memberFollowup.ok, true);
});

const SDLC_NO_JURY = `## Review round 1 — PR #10

**Result:** Clean: nothing kept, ready to merge. Send-backs: 0 of 3.

**Reviewer:** rev-bcl · **Coder:** cody-bcl

**Findings:** none, no jury required (the reviewer's pass found nothing to vote on).`;

test("sdlc-reviewer 1.8.0: a no-findings approval passes with no jury", () => {
  const res = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [{ id: 40, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-30T11:00:00Z", body: SDLC_NO_JURY }],
  });
  assert.equal(res.ok, true);
  assert.equal(res.source, "sdlc-reviewer-no-jury");
  assert.match(res.summary, /no jury required/);
});

test("the no-jury line never passes beside a findings table or a juror list, on an old head, or from the PR author", () => {
  const withTable = `${SDLC_NO_JURY}\n\n| ID | Severity | Where | Finding | Votes | Decision |\n|---|---|---|---|---|---|`;
  assert.equal(parseJurorTally(withTable).valid, false);
  const withJurors = `**Jurors:** juror-1 (a), juror-2 (b), juror-3 (c)\n${SDLC_NO_JURY}`;
  assert.equal(parseJurorTally(withJurors).valid, false);
  assert.equal(parseJurorTally("Findings: none, no jury required").valid, false);
  const stale = evaluateJurorTally({
    headSha: HEAD_B,
    reviews: [{ id: 41, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-30T11:00:00Z", body: SDLC_NO_JURY }],
  });
  assert.equal(stale.ok, false);
  const own = evaluateJurorTally({
    headSha: HEAD_A,
    prAuthor: "reviewer",
    reviews: [{ id: 42, ...REVIEWER, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-30T11:00:00Z", body: SDLC_NO_JURY }],
  });
  assert.equal(own.ok, false);
});

test("a 2-ballot sdlc-reviewer table (a juror shown as —) still fails", () => {
  const twoOfThree = `**Jurors:** juror-1 (gpt-oss-20b), juror-2 (grok-4.7-grok-sub), juror-3 (claude-haiku-5-5)\n\n| ID | Severity | Where | Finding | Votes | Decision |\n|---|---|---|---|---|---|\n| F1 | bug | \`a.ts:1\` | x | juror-1 (gpt-oss-20b): drop<br>juror-2 (grok-4.7-grok-sub): drop<br>juror-3 (claude-haiku-5-5): — | dropped (0/3) |`;
  assert.equal(parseJurorTally(twoOfThree).valid, false);
});

test("BR5 only a named bot's approval counts, whatever access another bot has", () => {
  const approval = (user, author_association = "NONE") => evaluateJurorTally({
    headSha: HEAD_A,
    prAuthor: "alice",
    reviews: [{ id: 90, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", author_association, user, body: AGY_TALLY }],
  }).ok;
  assert.equal(approval({ login: "agy-rev[bot]", type: "Bot" }), true);
  for (const login of ["github-actions[bot]", "agy-cody[bot]", "other-rev[bot]"]) {
    for (const assoc of ["NONE", "MEMBER", "COLLABORATOR", "OWNER"]) assert.equal(approval({ login, type: "Bot" }, assoc), false, `${login} ${assoc}`);
  }
  assert.equal(approval({ login: "agy-rev[bot]", type: "User" }, "MEMBER"), false, "a name alone is not the bot");
  assert.equal(approval({ login: "reviewer", type: "User" }, "MEMBER"), true, "people are judged as before");
});
