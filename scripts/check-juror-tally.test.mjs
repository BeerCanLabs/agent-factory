import assert from "node:assert/strict";
import test from "node:test";
import { evaluateJurorTally, parseJurorTally } from "./check-juror-tally.mjs";

const HEAD_A = "aaaa1111bbbb2222cccc3333dddd4444eeee5555";
const HEAD_B = "99991111bbbb2222cccc3333dddd4444eeee0000";

const AGY_TALLY = `### AGY-Rev Review
- **Juror 1 (Auth & security):** **APPROVE**
- **Juror 2 (Core logic & bounds):** **APPROVE**
- **Juror 3 (Tests & DA scope):** **APPROVE**`;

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
      { id: 1, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: AGY_TALLY },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.reason, "valid_tally_on_head");
  assert.deepEqual(res.jurors, { 1: "APPROVE", 2: "APPROVE", 3: "APPROVE" });
});

test("AC3: passes with sdlc-reviewer verdict table and clean 'No findings.' tallies", () => {
  const resTable = evaluateJurorTally({
    headSha: HEAD_B,
    reviews: [
      { id: 2, state: "APPROVED", commit_id: HEAD_B, submitted_at: "2026-11-29T10:05:00Z", body: SDLC_TABLE_TALLY },
    ],
  });
  assert.equal(resTable.ok, true);
  assert.equal(resTable.source, "sdlc-reviewer-table");

  const resClean = evaluateJurorTally({
    headSha: HEAD_B,
    reviews: [
      { id: 3, state: "APPROVED", commit_id: HEAD_B, submitted_at: "2026-11-29T10:06:00Z", body: SDLC_CLEAN_TALLY },
    ],
  });
  assert.equal(resClean.ok, true);
  assert.equal(resClean.source, "sdlc-reviewer-clean");
});

test("AC1/AC4: fails when APPROVED review on current head has no 3-juror tally", () => {
  const res = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [
      { id: 10, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: "LGTM!" },
    ],
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "missing_tally_on_approval");
});

test("AC1: passes when a later review on the SAME head provides the 3-juror tally", () => {
  const res = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [
      { id: 10, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: "LGTM!" },
      { id: 11, state: "COMMENTED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:02:00Z", body: AGY_TALLY },
    ],
  });
  assert.equal(res.ok, true);
  assert.equal(res.reviewId, 11);
});

test("AC2: fails when only 3-juror tally is on an earlier CHANGES_REQUESTED review", () => {
  const res = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [
      { id: 20, state: "CHANGES_REQUESTED", commit_id: HEAD_A, submitted_at: "2026-11-29T09:50:00Z", body: AGY_TALLY },
      { id: 21, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: "Looks good now." },
    ],
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "missing_tally_on_approval");
});

test("AC2: fails when only 3-juror tally is on an earlier commit SHA", () => {
  const res = evaluateJurorTally({
    headSha: HEAD_B,
    reviews: [
      { id: 30, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T09:40:00Z", body: AGY_TALLY },
      { id: 31, state: "APPROVED", commit_id: HEAD_B, submitted_at: "2026-11-29T10:00:00Z", body: "Re-approved." },
    ],
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "missing_tally_on_approval");
});

test("fails when a CHANGES_REQUESTED review follows APPROVED on the same head", () => {
  const res = evaluateJurorTally({
    headSha: HEAD_A,
    reviews: [
      { id: 40, state: "APPROVED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:00:00Z", body: AGY_TALLY },
      { id: 41, state: "CHANGES_REQUESTED", commit_id: HEAD_A, submitted_at: "2026-11-29T10:05:00Z", body: "Wait." },
    ],
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "changes_requested_after_approval");
});

test("rejects partial 2-juror tally or duplicate juror labels", () => {
  const partial = parseJurorTally("- **Juror 1:** **APPROVE**\n- **Juror 2:** **APPROVE**");
  assert.equal(partial.valid, false);

  const dupes = parseJurorTally("- **Juror 1:** **APPROVE**\n- **Juror 1:** **APPROVE**\n- **Juror 1:** **APPROVE**");
  assert.equal(dupes.valid, false);
});
