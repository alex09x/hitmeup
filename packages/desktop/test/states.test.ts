/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The States board without a display (crates/hitmeup-desktop tests/states.rs):
// offline (a countdown and Retry now, gone when connected; a certificate not
// trusted said so); nothing for you said only once read; a new group says how
// to fill it; making an agent (asked once, its own answer, a stopped network
// side said); a chat no longer readable is named. The paused agent DM is the
// agent board's (its own tests).

import { expect, test } from "bun:test";
import { createAgent, newAgentResult, offlineFor, offlineLine } from "../src/ui/desk-states.ts";
import { group, openOps, page, rig } from "./support.ts";

test("offline counts down and retries now", () => {
  const r = rig([]);
  r.asked();
  r.event({ e: "connection", offline: { until: r.shell.now() + 8_000, why: "timeout" } });
  expect(offlineFor(r.desk)).toBe(8);
  r.shell.at += 1_500;
  expect(offlineFor(r.desk)).toBe(7);
  expect(r.find("offline")).not.toBeNull();
  r.click("retry-now");
  expect(r.asked()).toEqual([{ c: "retry_now" }]);
  expect(offlineFor(r.desk)).toBe(0);
  r.event({ e: "connection" });
  expect(offlineFor(r.desk)).toBeUndefined();
  expect(r.find("offline")).toBeNull();
});

test("nothing for you is said only once read", () => {
  const r = rig([]);
  // Not read yet: reading, not "nothing".
  expect(r.find("for-you-unread")).not.toBeNull();
  expect(r.find("nothing-for-you")).toBeNull();
  const load = r.live.beginInbox();
  expect(r.live.finishInbox(load, [page([])])).toBe(true);
  r.sync();
  expect(r.find("nothing-for-you")).not.toBeNull();
  // A new connection: not read again yet.
  r.live.newEpoch();
  r.sync();
  expect(r.find("for-you-unread")).not.toBeNull();
});

test("a new group says how to fill it", () => {
  const r = rig([group("G", "release")]);
  const load = r.live.beginChat(["P", "group:G"]);
  r.live.finishChat(load, page([]));
  r.sync();
  openOps(r);
  expect(r.find("empty-chat")).not.toBeNull();
  const asked: [string, string][] = [];
  r.desk.boards.openSettings = (project, section) => void asked.push([project, section]);
  r.click("add-agent");
  r.click("add-members");
  expect(asked).toEqual([
    ["P", "agents"],
    ["P", "invites"],
  ]);
});

test("an agent is made once at a time, its own answer taken", () => {
  const r = rig([]);
  r.desk.boards.settingsProject = () => "P";
  createAgent(r.desk, " builder ");
  const a = r.asked();
  const c = a[0];
  if (a.length !== 1 || c?.c !== "create_agent" || c.project !== "P" || c.name !== "builder")
    throw new Error(JSON.stringify(a));
  const g = c.generation;
  // Once at a time.
  createAgent(r.desk, "other");
  expect(r.asked()).toEqual([]);
  // An earlier answer never counts; its own does.
  const made = (generation: number) =>
    r.event({
      e: "agent_created",
      project: "P",
      generation,
      result: { ok: true, value: ["id-builder", "builder"] },
    });
  made(g - 1);
  expect(newAgentResult(r.desk)).toBeUndefined();
  made(g);
  expect(newAgentResult(r.desk)).toEqual({ ok: true, value: "builder" });
  // A stopped network side is said.
  r.stopped = true;
  createAgent(r.desk, "tester");
  const why = newAgentResult(r.desk);
  expect(why?.ok === false && why.why).toContain("network side stopped");
});

test("an untrusted certificate is said in the banner", () => {
  // What to do, instead of a countdown.
  const r = rig([]);
  r.desk.setServer("https://hitmeup.local");
  const why = "cannot reach the server: invalid peer certificate: UnknownIssuer";
  r.event({ e: "connection", offline: { until: r.shell.now() + 8_000, why } });
  expect(String(offlineLine(r.desk))).toContain("isn't trusted by this computer (hitmeup.local)");
  expect(r.find("offline")).not.toBeNull();
  expect(r.find("open-servers")).not.toBeNull();
  // Sign in again with a CA file: the root shows the first run, once.
  const asked: string[] = [];
  r.desk.onSignInNeeded = (w) => void asked.push(w);
  r.click("reauth-ca");
  r.click("reauth-ca");
  expect(asked).toEqual([why]);
});

test("a chat no longer readable is named", () => {
  const r = rig([group("G", "release")]);
  r.event({ e: "chat_failed", key: ["P", "group:G"], why: "403", gone: true });
  expect(r.desk.loadNote(["P", "group:G"])).toBe(
    "You don't have access to #release any more. Messages you had loaded stay hidden.",
  );
});
