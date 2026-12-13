/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Groups of Requests on the board: a card per group with its Requests, issue
// numbers, reasons and state; Move, Take out and drag only for a group not in
// work and only for a person who manages the project; Approve only on a
// proposed group when the project requires approval.
import "./public-modules.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { installDom } from "./fake-dom.ts";
// @ts-expect-error plain browser module
import { drawBoard, updateBoard } from "../assets/work/board.mjs";
// @ts-expect-error plain browser module
import { link } from "../assets/work/data.mjs";

let dom: ReturnType<typeof installDom>;
beforeEach(() => {
  dom = installDom();
});
afterEach(() => dom.restore());
const tick = () => new Promise((r) => setTimeout(r, 0));

const item = (code: string, issue: number | null, reason = "same area") => ({
  request_id: `id-${code}`,
  code,
  title: `Title of ${code}`,
  request_state: "inbox",
  issue_number: issue,
  position: 0,
  reason,
});
const group = (code: string, state: string, requests: any[], rev = 1) => ({
  id: `id-${code}`,
  code,
  state,
  reason: `reason of ${code}`,
  rev,
  requests,
});
const dataOf = (request_groups: any[], extra: any = {}) => ({
  requests: [],
  planner_places: ["dev"],
  work_group_hints: [],
  request_groups,
  groups_need_approval: false,
  may_manage_groups: true,
  ...extra,
});
function mount(data: any, over: any = {}) {
  const calls: any[] = [];
  let refreshed = 0;
  const ctx = {
    project: "site",
    scope: "/projects/site",
    waits: [],
    link,
    signal: new AbortController().signal,
    refresh: () => {
      refreshed++;
    },
    api: async (path: string, o: any) => {
      calls.push({ path, ...o });
      if (over.fail) throw new Error("This group is in work.");
      return {};
    },
  };
  const root = drawBoard(ctx, data, ["dev"]);
  dom.body.append(root);
  return { root, ctx, calls, refreshed: () => refreshed };
}
const two = () => [
  group("g1", "approved", [item("site-1", 11, "touches the login"), item("site-2", 12)], 4),
  group("g2", "approved", [item("site-3", null)], 7),
];
const labels = (root: any, sel = "button") => root.querySelectorAll(sel).map((b: any) => b.textContent);

test("the next release lists waiting groups and offers authorised actions", async () => {
  const train = { waiting: [{ code: "g1", urgent: false }], due: { at: 1700000000000, label: "in 3h" }, train: null };
  const groups = [group("g1", "done", []), group("g2", "done", [])];
  const m = mount(dataOf(groups, { release_train: train }));
  const block = m.root.querySelector(".next-release");
  expect(block.textContent).toContain("g1");
  expect(block.textContent).not.toContain("g2");
  expect(block.textContent).toContain("in 3h");
  expect(block.textContent).toContain(new Date(train.due.at).toLocaleString());
  expect(m.root.querySelector("[data-group='g1']").textContent).toContain("Waits for release");
  block.querySelector("button").click();
  await tick();
  expect(m.calls[0].path).toBe("/projects/site/release-train/now");
  const hidden = mount(dataOf(groups, { release_train: train, may_manage_groups: false }));
  expect(hidden.root.querySelector(".next-release button")).toBeNull();
});

test("urgent toggle sends the new flag and revision", async () => {
  const m = mount(dataOf(two(), { release_train: { waiting: [], due: null, train: null } }));
  m.root.querySelector("[data-group='g1'] [data-act='urgent']").click();
  await tick();
  expect(m.calls[0]).toMatchObject({ path: "/projects/site/request-groups/g1/urgent", method: "POST", body: { urgent: true, if_rev: 4 } });
});

test("a group card lists its Requests with issue numbers, the reasons and the state", () => {
  const { root } = mount(dataOf(two()));
  const cards = root.querySelectorAll(".group");
  expect(cards).toHaveLength(2);
  const text = cards[0].textContent;
  expect(text).toContain("g1");
  expect(text).toContain("Approved");
  expect(text).toContain("reason of g1");
  expect(text).toContain("site-1");
  expect(text).toContain("#11");
  expect(text).toContain("Title of site-2");
  expect(text).toContain("#12");
  expect(text).toContain("touches the login");
  expect(cards[1].textContent).not.toContain("#1");
  expect(root.querySelectorAll(".group__req")).toHaveLength(3);
});

test("a board without groups has no group cards", () => {
  const { root } = mount(dataOf([]));
  expect(root.querySelectorAll(".group")).toHaveLength(0);
});

test("a state in work shows its name and offers no Move or Take out", () => {
  const { root } = mount(dataOf([group("g1", "group_review", [item("site-1", 1), item("site-2", 2)]), ...two().slice(1)]));
  const working = root.querySelector("[data-group='g1']");
  expect(working.textContent).toContain("Group review");
  expect(working.querySelectorAll("button")).toHaveLength(0);
  expect(working.querySelectorAll("[draggable='true']")).toHaveLength(0);
  expect(root.querySelector("[data-group='g2']").querySelectorAll("select")).toHaveLength(0);
});

test("a person who does not manage the project gets no controls", () => {
  const { root } = mount(dataOf(two(), { may_manage_groups: false }));
  expect(root.querySelectorAll(".group button")).toHaveLength(0);
  expect(root.querySelectorAll("[draggable='true']")).toHaveLength(0);
});

test("Move sends the Request to the chosen group at its revision and reads the board again", async () => {
  const m = mount(dataOf(two()));
  const row = m.root.querySelector("[data-request='site-1']");
  row.querySelector("select").value = "g2";
  row.querySelectorAll("button").find((b: any) => b.textContent === "Move").click();
  await tick();
  expect(m.calls).toEqual([
    expect.objectContaining({ path: "/projects/site/requests/site-1/group/move", method: "POST", body: { to: "g2", if_rev: 7 } }),
  ]);
  expect(m.refreshed()).toBe(1);
  expect(m.root.textContent).toContain("Moved site-1 to g2.");
});

test("dragging a Request onto another group moves it; onto its own group does nothing", async () => {
  const m = mount(dataOf(two()));
  const row = m.root.querySelector("[data-request='site-2']");
  expect(row.getAttribute("draggable")).toBe("true");
  row.dispatch("dragstart", { dataTransfer: { setData() {} } });
  const own = m.root.querySelector("[data-group='g1']");
  own.dispatch("drop");
  await tick();
  expect(m.calls).toHaveLength(0);
  row.dispatch("dragstart", { dataTransfer: { setData() {} } });
  const target = m.root.querySelector("[data-group='g2']");
  expect(target.dispatch("dragover")).toBe(true);
  target.dispatch("drop");
  await tick();
  expect(m.calls[0]).toMatchObject({ path: "/projects/site/requests/site-2/group/move", body: { to: "g2", if_rev: 7 } });
});

test("a group in work is no drop target", async () => {
  const m = mount(dataOf([...two().slice(0, 1), group("g2", "working", [item("site-3", null)])]));
  m.root.querySelector("[data-request='site-1']").dispatch("dragstart", { dataTransfer: { setData() {} } });
  const target = m.root.querySelector("[data-group='g2']");
  expect(target.dispatch("dragover")).toBe(false);
  target.dispatch("drop");
  await tick();
  expect(m.calls).toHaveLength(0);
});

test("Take out sends the group's revision; a Request alone in its group has no Take out", async () => {
  const m = mount(dataOf(two()));
  expect(m.root.querySelector("[data-request='site-3']").querySelectorAll("button").map((b: any) => b.textContent)).toEqual(["Move"]);
  m.root.querySelector("[data-request='site-2']").querySelectorAll("button").find((b: any) => b.textContent === "Take out").click();
  await tick();
  expect(m.calls[0]).toMatchObject({ path: "/projects/site/requests/site-2/group/take-out", method: "POST", body: { if_rev: 4 } });
  expect(m.refreshed()).toBe(1);
});

test("a refusal is shown, the buttons work again and the board is read again", async () => {
  const m = mount(dataOf(two()), { fail: true });
  const take = m.root.querySelector("[data-request='site-2']").querySelectorAll("button").find((b: any) => b.textContent === "Take out");
  take.click();
  await tick();
  expect(m.root.querySelector(".group-note").textContent).toContain("This group is in work.");
  expect(take.disabled).toBe(false);
  expect(m.refreshed()).toBe(1);
});

test("Approve shows on a proposed group only when approval is required", async () => {
  const proposed = [group("g1", "proposed", [item("site-1", 1)], 3), group("g2", "approved", [item("site-2", 2)])];
  const no = mount(dataOf(proposed));
  expect(labels(no.root)).not.toContain("Approve");
  dom.body.replaceChildren();
  const m = mount(dataOf(proposed, { groups_need_approval: true }));
  expect(m.root.querySelector("[data-group='g1']").textContent).toContain("Proposed, waits for approval");
  expect(labels(m.root).filter((l: string) => l === "Approve")).toHaveLength(1);
  expect(m.root.querySelector("[data-group='g2']").querySelectorAll("button").map((b: any) => b.textContent)).not.toContain("Approve");
  m.root.querySelector("[data-group='g1']").querySelector("button[data-act='approve']").click();
  await tick();
  expect(m.calls[0]).toMatchObject({ path: "/projects/site/request-groups/g1/approve", method: "POST", body: { if_rev: 3 } });
  dom.body.replaceChildren();
  const other = mount(dataOf(proposed, { groups_need_approval: true, may_manage_groups: false }));
  expect(labels(other.root)).not.toContain("Approve");
});

test("c4: a group card says how far its branch is behind the base, and nothing when 0 or unknown", () => {
  const behind = (code: string, n: number | null, base: string | null = "main") => ({
    ...group(code, "working", [item(`site-${code}`, null)]),
    behind: n,
    behind_base: base,
  });
  const { root } = mount(dataOf([behind("g1", 3), behind("g2", 0), behind("g3", null), behind("g4", 1, "trunk")]));
  const text = (code: string) => root.querySelector(`[data-group='${code}']`).textContent;
  expect(text("g1")).toContain("behind main by 3 commits");
  expect(text("g2")).not.toContain("behind");
  expect(text("g3")).not.toContain("behind");
  expect(text("g4")).toContain("behind trunk by 1 commit");
  expect(root.querySelectorAll(".group__behind")).toHaveLength(2);
  // A group that is not measured at all (an older server) shows no such text either.
  dom.body.replaceChildren();
  const old = mount(dataOf(two()));
  expect(old.root.querySelectorAll(".group__behind")).toHaveLength(0);
});

test("a group card says the state of its merge Run, and the manual steps once it failed", () => {
  const MANUAL = "The merge Run failed 2 times: check out hmu/group/g2, merge main into it, resolve, push.";
  const merging = (code: string, state: string | undefined, note: string | null = null) => ({
    ...group(code, "working", [item(`site-${code}`, null)]),
    merge_state: state,
    merge_note: note,
  });
  const { root } = mount(dataOf([merging("g1", "wanted"), merging("g2", "failed", MANUAL), merging("g3", "idle"), merging("g4", undefined)]));
  const at = (code: string) => root.querySelector(`[data-group='${code}']`).querySelector(".group__merge");
  expect(at("g1").textContent).toContain("A merge Run will merge the base");
  expect(at("g2").textContent).toBe(MANUAL);
  expect(at("g2").dataset.merge).toBe("failed");
  expect(at("g3")).toBeFalsy();
  expect(at("g4")).toBeFalsy();
});

test("a repaint updates the cards in place and keeps their handlers", async () => {
  const first = dataOf(two());
  const m = mount(first);
  const next = dataOf([group("g1", "approved", [item("site-1", 11)], 5), group("g2", "approved", [item("site-3", null), item("site-2", 12)], 8)]);
  const fresh = drawBoard(m.ctx, next, ["dev"]);
  updateBoard(m.root, fresh, first, next, m.ctx);
  expect(m.root.querySelector("[data-group='g2']").querySelectorAll(".group__req")).toHaveLength(2);
  expect(m.root.querySelector("[data-group='g1']").querySelectorAll(".group__req")).toHaveLength(1);
  expect(m.root.querySelector("[data-group='g2']").dataset.rev).toBe("8");
  const row = m.root.querySelector("[data-request='site-3']");
  row.querySelector("select").value = "g1";
  row.querySelectorAll("button").find((b: any) => b.textContent === "Move").click();
  await tick();
  expect(m.calls[0]).toMatchObject({ path: "/projects/site/requests/site-3/group/move", body: { to: "g1", if_rev: 5 } });
});
