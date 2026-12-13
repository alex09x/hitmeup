/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
// The Resume button on the card of a group in waiting_for_person: only there,
// only for a person who manages groups; the click posts to the resume route.
import "./public-modules.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { installDom } from "./fake-dom.ts";
// @ts-expect-error plain browser module
import { drawBoard } from "../assets/work/board.mjs";
// @ts-expect-error plain browser module
import { link } from "../assets/work/data.mjs";

let dom: ReturnType<typeof installDom>;
beforeEach(() => {
  dom = installDom();
});
afterEach(() => dom.restore());
const tick = () => new Promise((r) => setTimeout(r, 0));

type Group = { id: string; code: string; state: string; reason: string; rev: number; requests: [] };
type Call = { path: string; method?: string; body?: Record<string, unknown> };

const group = (code: string, state: string, rev = 1): Group => ({
  id: `id-${code}`,
  code,
  state,
  reason: `reason of ${code}`,
  rev,
  requests: [],
});

function mount(groups: Group[], manage = true) {
  const calls: Call[] = [];
  const ctx = {
    project: "site",
    scope: "/projects/site",
    waits: [],
    link,
    signal: new AbortController().signal,
    refresh: () => {},
    api: async (path: string, o?: Omit<Call, "path">) => {
      calls.push({ path, ...o });
      return {};
    },
  };
  const data = {
    requests: [],
    planner_places: ["dev"],
    work_group_hints: [],
    request_groups: groups,
    groups_need_approval: false,
    may_manage_groups: manage,
  };
  const root = drawBoard(ctx, data, ["dev"]);
  dom.body.append(root);
  return { root, calls };
}

test("Resume shows only on a group in waiting_for_person", () => {
  const m = mount([group("g1", "waiting_for_person"), group("g2", "approved")]);
  expect(m.root.querySelector("[data-group='g1'] [data-act='resume']")).not.toBeNull();
  expect(m.root.querySelector("[data-group='g2'] [data-act='resume']")).toBeNull();
  const hidden = mount([group("g1", "waiting_for_person")], false);
  expect(hidden.root.querySelector("[data-act='resume']")).toBeNull();
});

test("the click posts to the resume route with the revision and the note", async () => {
  const m = mount([group("g1", "waiting_for_person", 5)]);
  const card = m.root.querySelector("[data-group='g1']");
  card.querySelector(".group__resume-note").value = " branch fixed ";
  card.querySelector("[data-act='resume']").click();
  await tick();
  expect(m.calls[0]).toMatchObject({
    path: "/projects/site/request-groups/g1/resume",
    method: "POST",
    body: { if_rev: 5, note: "branch fixed" },
  });
});

test("an empty note is not sent", async () => {
  const m = mount([group("g1", "waiting_for_person", 2)]);
  m.root.querySelector("[data-group='g1'] [data-act='resume']").click();
  await tick();
  expect(m.calls[0]?.body).toEqual({ if_rev: 2 });
});
