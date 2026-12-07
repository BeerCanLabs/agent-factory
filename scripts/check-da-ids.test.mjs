import assert from "node:assert/strict";
import test from "node:test";
import { addedIds, findCollisions, rowIds } from "./check-da-ids.mjs";

const row = (id, rest = "x") => `| **${id}** | ${rest} |`;

test("rowIds reads GAP and TSK row ids only", () => {
  const text = [row("GAP-001"), row("TSK-002"), "prose mentioning **GAP-003** inline", "| **NOTE-4** | x |"].join("\n");
  assert.deepEqual(rowIds(text), ["GAP-001", "TSK-002"]);
});

test("addedIds counts new rows, ignores edited rows and file headers", () => {
  const diff = [
    "--- a/DESIGN_AUTHORITY.md",
    "+++ b/DESIGN_AUTHORITY.md",
    `-${row("GAP-010", "open")}`,
    `+${row("GAP-010", "resolved")}`,
    `+${row("GAP-500")}`,
    `+${row("TSK-600", "GAP-500")}`,
    ` ${row("GAP-001")}`,
  ].join("\n");
  assert.deepEqual(addedIds(diff), ["GAP-500", "TSK-600"]);
});

test("AC1: fails and names ids already on main", () => {
  const f = findCollisions({ added: ["GAP-5", "TSK-7"], mainIds: ["GAP-5"], others: [], self: 10 });
  assert.equal(f.length, 1);
  assert.match(f[0], /GAP-5 already exists on main/);
});

test("AC1: fails and names the other open PR", () => {
  const f = findCollisions({ added: ["GAP-5"], mainIds: [], others: [{ number: 637, added: ["GAP-5"] }], self: 640 });
  assert.equal(f.length, 1);
  assert.match(f[0], /GAP-5 is also added by open pull request #637/);
});

test("fails on an id added twice in the same PR", () => {
  const f = findCollisions({ added: ["TSK-1", "TSK-1"], mainIds: [], others: [], self: 1 });
  assert.match(f[0], /more than once/);
});

test("AC2: passes when ids are unique against main and other PRs", () => {
  assert.deepEqual(
    findCollisions({ added: ["GAP-9", "TSK-9"], mainIds: ["GAP-1"], others: [{ number: 3, added: ["GAP-2"] }], self: 4 }),
    [],
  );
});

test("older reservation wins: a later PR does not block an earlier one", () => {
  const later = { number: 640, added: ["GAP-5"] };
  assert.deepEqual(findCollisions({ added: ["GAP-5"], mainIds: [], others: [later], self: 637 }), []);
  assert.equal(findCollisions({ added: ["GAP-5"], mainIds: [], others: [{ number: 637, added: ["GAP-5"] }], self: 640 }).length, 1);
});

test("AC3: a double reservation (GAP-289 / TSK-370) fails the later PR with both ids named", () => {
  const f = findCollisions({
    added: ["GAP-289", "TSK-370"],
    mainIds: [],
    others: [{ number: 583, added: ["GAP-289", "TSK-370"] }],
    self: 600,
  });
  assert.equal(f.length, 2);
  assert.ok(f.some((m) => m.includes("GAP-289")) && f.some((m) => m.includes("TSK-370")));
});
