/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The States board's fences (crates/hitmeup-desktop tests/states_fences.rs):
// making an agent is per project (an answer shows only in its own project, a
// left project takes it along); an empty group's members are added to THAT
// group, one at a time, each answer its own; a failed read-back is said and
// asked again on the refresh; a seat set meanwhile keeps its role. The
// Settings board's Agents section is the boards' (their own tests).

import { expect, test } from "bun:test";
import {
  addToGroup,
  groupAdded,
  groupCandidates,
  groupPending,
  groupRole,
  groupUnread,
} from "../src/ui/desk-group.ts";
import { createAgent, newAgentPending, newAgentResult } from "../src/ui/desk-states.ts";
import { group, openOps, page, type Rig, rig } from "./support.ts";

const member = (id: string, name: string, kind: string) => ({
  id,
  name,
  kind,
  role: "owner",
  roles: [],
});
const members = (r: Rig, project: string, list: unknown[]) =>
  r.event({ e: "members", project, members: page(list) });

test("making an agent is per project", () => {
  const r = rig([]);
  r.event({
    e: "projects",
    projects: [
      ["P", "shop"],
      ["Q", "lab"],
    ],
  });
  let shown = "P";
  r.desk.boards.settingsProject = () => shown;
  createAgent(r.desk, "builder");
  const a = r.asked()[0];
  if (a?.c !== "create_agent") throw new Error("asked");
  const gp = a.generation;
  // Q is not blocked by P, and shows nothing of P's.
  shown = "Q";
  expect(newAgentPending(r.desk)).toBe(false);
  createAgent(r.desk, "tester");
  expect(r.asked().some((c) => c.c === "create_agent" && c.project === "Q")).toBe(true);
  r.event({
    e: "agent_created",
    project: "P",
    generation: gp,
    result: { ok: true, value: ["id-b", "builder"] },
  });
  expect(newAgentResult(r.desk)).toBeUndefined();
  // Back in P: P's own answer.
  shown = "P";
  expect(newAgentResult(r.desk)).toEqual({ ok: true, value: "builder" });
  // P left: its making goes too.
  r.event({ e: "projects", projects: [["Q", "lab"]] });
  r.event({
    e: "projects",
    projects: [
      ["P", "shop"],
      ["Q", "lab"],
    ],
  });
  expect(newAgentResult(r.desk)).toBeUndefined();
});

/** #release open, empty: the generation of its group read. */
function openGroup(r: Rig): number {
  const load = r.live.beginChat(["P", "group:G"]);
  r.live.finishChat(load, page([]));
  r.sync();
  openOps(r);
  r.asked();
  const g = r.groups.findLast((c) => c.c === "group" && c.project === "P" && c.group === "G");
  if (g?.c !== "group") throw new Error("the group is read");
  return g.generation;
}

const view = (ids: string[]) => ({
  id: "G",
  name: "release",
  members: ids.map((i) => ({ id: i, name: i, role: "member" })),
});

const answer = (r: Rig, generation: number, result: unknown, added?: unknown) =>
  r.event({
    e: "group",
    project: "P",
    group: "G",
    generation,
    result: result as { ok: true; value: unknown },
    ...(added === undefined ? {} : { added: added as { ok: true; value: string } }),
  });

const names = (r: Rig) => (groupCandidates(r.desk) ?? []).map((m) => m.name);

const theOneAdd = (r: Rig) => {
  const a = r.asked();
  const c = a[0];
  if (a.length !== 1 || c?.c !== "group_add") throw new Error(JSON.stringify(a));
  return c;
};

test("an empty group's members are added to it", () => {
  const r = rig([group("G", "release")]);
  members(r, "P", [
    member("id-alex", "alex", "human"),
    member("id-bob", "bob", "human"),
    member("id-b", "builder", "agent"),
  ]);
  const g = openGroup(r);
  expect(r.find("group-adds")).not.toBeNull();
  answer(r, g, { ok: true, value: view(["id-alex"]) });
  expect(names(r)).toEqual(["bob", "builder"]);
  r.click("group-add-bob");
  const add = theOneAdd(r);
  expect(add.member).toBe("id-bob");
  // One at a time.
  const m = groupCandidates(r.desk)?.[1];
  if (m === undefined) throw new Error("builder");
  addToGroup(r.desk, m);
  expect(r.asked()).toEqual([]);
  // An earlier read's answer never counts.
  answer(r, g, { ok: true, value: view(["id-alex"]) });
  expect(groupPending(r.desk)).toBe(true);
  answer(
    r,
    add.generation,
    { ok: true, value: view(["id-alex", "id-bob"]) },
    { ok: true, value: "bob" },
  );
  expect(names(r)).toEqual(["builder"]);
  expect(groupAdded(r.desk)).toEqual({ ok: true, value: "bob" });
});

test("a failed read-back is said and asked again", () => {
  // The add went through, its read-back failed.
  const r = rig([group("G", "release")]);
  members(r, "P", [
    member("id-alex", "alex", "human"),
    member("id-bob", "bob", "human"),
    member("id-b", "builder", "agent"),
  ]);
  const g = openGroup(r);
  answer(r, g, { ok: true, value: view(["id-alex"]) });
  r.click("group-add-builder");
  const ga = theOneAdd(r).generation;
  answer(r, ga, { ok: false, why: "503 Service Unavailable" }, { ok: true, value: "builder" });
  expect(groupUnread(r.desk)).toBe("503 Service Unavailable");
  expect(r.find("group-stale")).not.toBeNull();
  // The refresh asks again; the fresh read replaces it.
  r.groups = [];
  r.desk.refresh();
  r.asked();
  const again = r.groups[0];
  if (r.groups.length !== 1 || again?.c !== "group") throw new Error(JSON.stringify(r.groups));
  answer(r, again.generation, { ok: true, value: view(["id-alex", "id-b"]) });
  expect(groupUnread(r.desk)).toBeUndefined();
  expect(names(r)).toEqual(["bob"]);
  // bob was seated as admin meanwhile: the add keeps it, and says so.
  r.click("group-add-bob");
  const gb = theOneAdd(r).generation;
  const seated = {
    id: "G",
    members: [
      { id: "id-alex", name: "alex", role: "admin" },
      { id: "id-bob", name: "bob", role: "admin" },
    ],
  };
  answer(r, gb, { ok: true, value: seated }, { ok: true, value: "bob" });
  expect(groupRole(r.desk, "bob")).toBe("admin");
  expect(r.find("group-adds")?.textContent).toContain("bob was already in this group, as admin.");
});
