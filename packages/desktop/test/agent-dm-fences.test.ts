/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The AgentDM panel's fences (crates/hitmeup-desktop tests/
// agent_dm_fences.rs): only the newest trace asked is taken, so a late older
// answer never overwrites a newer one; a deleted request takes its trace
// with it; an earlier visit's answer never counts; a slow devices read is
// waited for; a first DM to an agent gets its panel as soon as it becomes
// the real DM; a long device list scrolls into view. (happy-dom has no
// layout: that test checks the list is in the panel's scrolling part and
// that boards.css makes that part scroll.)

import { expect, test } from "bun:test";
import { join } from "node:path";
import { agentOfOpen, dmDevices, requestPanel } from "../src/ui/desk-agent.ts";
import { open } from "../src/ui/desk-newdm.ts";
import {
  builderDm,
  deleted,
  deviceGens,
  devicesAs,
  devicesOf,
  inDm,
  load,
  openDm,
  trace,
  traced,
  tracedAs,
  traces,
} from "./agent-support.ts";
import { boardsRig } from "./boards-support.ts";
import { group, page, type Rig } from "./support.ts";

const state = (r: Rig) => requestPanel(r.desk)?.lines[1]?.[1];

test("a late older answer never overwrites a newer one", () => {
  const [r] = boardsRig([builderDm()]);
  const m1 = inDm("M1", 1, ["alex", "human"], "rebuild");
  const m3 = inDm("M3", 3, ["alex", "human"], "and x86");
  load(r, [m1]);
  openDm(r);
  load(r, [m1, m3]);
  // M3 is deleted: M1 is the request again, asked anew.
  load(r, [m1, deleted(m3)]);
  const t = traces(r.asked());
  expect(t.map(([m]) => m)).toEqual(["M1", "M3", "M1"]);
  // The answers come in reverse: only the newest asked is taken.
  tracedAs(r, "M1", t[2]?.[1] ?? 0, { ok: true, value: trace("M1", "acked") });
  tracedAs(r, "M3", t[1]?.[1] ?? 0, { ok: true, value: trace("M3", "delivered") });
  tracedAs(r, "M1", t[0]?.[1] ?? 0, { ok: true, value: trace("M1", "delivered") });
  expect(state(r)).toBe("acknowledged 10:21");
  // The last own message is deleted: no request, nothing shown, nothing traced.
  load(r, [deleted(m1)]);
  expect(state(r)).toBeUndefined();
  expect(r.find("no-request")).not.toBeNull();
  r.desk.refresh();
  const asked = r.asked();
  expect(traced(asked)).toEqual([]);
  // (The devices read asked on opening is still unanswered: waited for.)
  expect(deviceGens(asked)).toEqual([]);
});

test("an answer from an earlier visit never counts", () => {
  const [r] = boardsRig([group("G", "ops"), builderDm()]);
  load(r, [inDm("M1", 1, ["alex", "human"], "rebuild")]);
  openDm(r);
  // Left for #ops and opened again, the first trace still unanswered.
  const ops = r.desk.sidebar()?.groups[0];
  if (ops === undefined) throw new Error("no group");
  open(r.desk, ops);
  openDm(r);
  const t = traces(r.asked());
  expect(t.map(([m]) => m)).toEqual(["M1", "M1"]);
  const [first, second] = [t[0]?.[1] ?? 0, t[1]?.[1] ?? 0];
  expect(first).not.toBe(second);
  // The first visit's late answer, a success or a failure, changes nothing.
  tracedAs(r, "M1", first, { ok: true, value: trace("M1", "acked") });
  tracedAs(r, "M1", first, { ok: false, why: "503" });
  expect(state(r)).toBeUndefined();
  r.desk.refresh();
  expect(traced(r.asked())).toEqual([]);
  tracedAs(r, "M1", second, { ok: true, value: trace("M1", "delivered") });
  expect(state(r)).toBe("delivered");
});

test("a slow devices read is waited for, not superseded", () => {
  const [r] = boardsRig([builderDm()]);
  openDm(r);
  const g = deviceGens(r.asked())[0] ?? 0;
  // Slower than a refresh: no second read is started meanwhile.
  r.desk.refresh();
  expect(deviceGens(r.asked())).toEqual([]);
  devicesAs(r, g, { ok: true, value: devicesOf(["ram7"]) });
  const names = () => {
    const v = dmDevices(r.desk);
    return v?.ok === true ? v.value.map((s) => s.name) : [];
  };
  expect(names()).toEqual(["ram7"]);
  expect(r.find("device-ram7")).not.toBeNull();
  // Answered: the next refresh reads anew.
  r.desk.refresh();
  const fresh = deviceGens(r.asked());
  expect(fresh.length).toBe(1);
  expect(fresh[0] ?? 0).toBeGreaterThan(g);
  // A failed answer also ends the wait.
  devicesAs(r, fresh[0] ?? 0, { ok: false, why: "503" });
  r.desk.refresh();
  expect(deviceGens(r.asked()).length).toBe(1);
});

test("a first DM to an agent gets its panel when it becomes real", () => {
  const [r] = boardsRig([]);
  const builder = { id: "id-builder", name: "builder", kind: "agent", roles: [] };
  r.event({ e: "members", project: "P", members: page([builder]) });
  r.jump();
  r.typeHere("@builder");
  r.key("Enter");
  expect(agentOfOpen(r.desk)).toBeUndefined();
  r.type("rebuild");
  r.key("Enter");
  r.asked();
  // The chat list names the DM; its first page has the text.
  load(r, [inDm("M1", 1, ["alex", "human"], "rebuild")]);
  r.event({ e: "chats", project: "P", chats: page([builderDm()]) });
  const asked = r.asked();
  expect(deviceGens(asked).length).toBe(1);
  expect(traced(asked)).toEqual(["M1"]);
  expect(agentOfOpen(r.desk)).toEqual(["id-builder", "builder"]);
  expect(r.find("agent-panel")).not.toBeNull();
});

test("a long device list scrolls into view", async () => {
  const [r] = boardsRig([builderDm()]);
  openDm(r);
  const g = deviceGens(r.asked())[0] ?? 0;
  const names = Array.from({ length: 60 }, (_, i) => `d${i}`);
  devicesAs(r, g, { ok: true, value: devicesOf(names) });
  // Every device, the last too, is in the panel's scrolling part; the profile link stays above it.
  const last = r.find("device-d59");
  const scroll = last?.closest(".agent-panel > .scroll");
  expect(scroll).not.toBeNull();
  expect(scroll?.parentElement?.querySelector(":scope > .link")?.textContent).toBe(
    "builder's profile",
  );
  // That part takes what height is left and scrolls (boards.css; the panel is a column that may shrink).
  const css = (await Bun.file(join(import.meta.dir, "../assets/boards.css")).text()).replace(
    /\s+/g,
    " ",
  );
  const rule = (sel: string) => css.match(new RegExp(`${sel} \\{([^}]*)\\}`))?.[1] ?? "";
  expect(rule("\\.agent-panel > \\.scroll")).toContain("overflow-y: auto");
  expect(rule("\\.agent-panel > \\.scroll")).toContain("min-height: 0");
  expect(rule("\\.agent-panel")).toContain("flex-direction: column");
  expect(rule("\\.agent-panel")).toContain("min-height: 0");
});
