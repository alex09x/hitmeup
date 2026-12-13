/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// A worker that hands over for a deploy shows on the board as a blocker line,
// beside the other blockers, and the line is gone with the report.
import { test, expect, beforeEach, afterEach } from "bun:test";
import { plugin } from "bun";
import { installDom } from "./fake-dom";
plugin({
  name: "web-public-modules",
  setup(build) {
    build.onResolve({ filter: /route-text\.mjs$/ }, () => ({
      path: import.meta.dir + "/../assets/work/route-text.ts",
    }));
  },
});
const { drawBoard, updateBoard } = await import("../assets/work/board.mjs");

let dom: ReturnType<typeof installDom>;
beforeEach(() => {
  dom = installDom();
});
afterEach(() => dom.restore());

const ROLE = "Work is stopped: the build role is unavailable: x";
const TEXT = "The worker mac1 is handing over for a deploy and waits for: group-releases site g1";
const dataOf = (blockers?: any[]) => ({
  requests: [],
  planner_places: ["dev"],
  work_group_hints: [],
  blockers,
});
const notes = (root: any) =>
  root.querySelectorAll(".blockers .blocker").map((n: any) => n.textContent);

test("the board shows the blocker text of a draining worker among the others", () => {
  const life = new AbortController();
  const ctx = {
    project: "site",
    scope: "/projects/site",
    waits: [],
    link: () => "#",
    signal: life.signal,
    api: async () => ({}),
    go: () => {},
  };
  const first = { ...dataOf([
    { kind: "role_unavailable", role: "build", repo: "main", why: "x", text: ROLE },
    { kind: "worker_draining", worker: "mac1", text: TEXT },
  ]), lane_activity: {
    idle_passes: 3,
    runs_taken: 2,
    lanes: [{worker: "mac1", repo: "main", role: "build", lane: 0,
      idle_passes: 3, runs_taken: 2, why: "waiting for CI"}],
  }};
  const root = drawBoard(ctx, first, ["dev"]);
  dom.body.append(root);
  expect(notes(root)).toEqual([ROLE, TEXT]);
  expect(root.querySelector(".lane-activity").textContent).toContain("Past hour: 3 idle passes, 2 Runs taken");
  expect(root.querySelector(".lane-activity").textContent).toContain("build lane 1 · 3 idle passes, 2 Runs taken · waiting for CI");
  const next = { ...dataOf([]), lane_activity: {idle_passes: 0, runs_taken: 0, lanes: []}};
  updateBoard(root, drawBoard(ctx, next, ["dev"]), first, next, ctx);
  expect(notes(root)).toEqual([]);
  expect(root.querySelector(".lane-activity").textContent).toBe("Past hour: 0 idle passes, 0 Runs taken");
});
