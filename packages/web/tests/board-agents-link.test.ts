/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// Where the board mentions limits it only links to the global agents list.
import {test, expect, beforeEach, afterEach} from "bun:test";
import {plugin} from "bun";
import {installDom} from "./fake-dom";
plugin({name: "web-public-modules", setup(build) {
  build.onResolve({filter: /route-text\.mjs$/}, () => ({path: import.meta.dir + "/../assets/work/route-text.ts"}));
}});
const {drawBoard} = await import("../assets/work/board.mjs");

let dom: ReturnType<typeof installDom>;
beforeEach(() => { dom = installDom(); });
afterEach(() => dom.restore());

const ctx = () => ({project: "p", scope: "/projects/p", waits: [], link: (to: any) => "/" + to.view + "/" + (to.tab || ""),
  signal: new AbortController().signal, api: async () => ({}), go: () => {}});
const held = [{tool: "claude", machine: "Studio", left: 0.05, threshold: 0.1, resets_at: Math.floor(Date.now() / 1000) + 7200}];

test("the board shows a link to the agents list next to a held note, and no limits data of its own", () => {
  const root = drawBoard(ctx(), {requests: [], planner_places: ["dev"], work_group_hints: [], held}, ["dev"]);
  dom.body.append(root);
  const link = root.querySelector(".held-link a");
  expect(link.href).toBe("/settings/agents");
  expect(root.querySelectorAll(".agent-limits").length).toBe(0);
  const none = drawBoard(ctx(), {requests: [], planner_places: ["dev"], work_group_hints: []}, ["dev"]);
  expect(none.querySelector(".held-link")).toBeNull();
});
