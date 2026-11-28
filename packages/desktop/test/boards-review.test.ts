/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The boards' fences from the OCR review of the TypeScript port: a
// privileged device list never outlives a reopen or a disconnect; a removal
// asked before a reconnect or another action is asked again; Resume and Use
// this CA file are asked once; an invite never sends a role no longer
// given; a star not kept survives a later answer; a save waits for the
// server's values after an earlier one took effect; the starter settles
// every keep when the network process stops.

import { expect, test } from "bun:test";
import type { FromHost } from "../src/host.ts";
import { dmDevices } from "../src/ui/desk-agent.ts";
import { open } from "../src/ui/desk-newdm.ts";
import { shownDevices } from "../src/ui/desk-profile.ts";
import { HostStarter } from "../src/ui/starter.ts";
import {
  acts,
  agentView,
  builderDm,
  deviceGens,
  devicesAs,
  devicesOf,
  openDm,
  profile,
  viewAs,
  viewGens,
} from "./agent-support.ts";
import { boardsRig, withStarter } from "./boards-support.ts";
import { group, page, type Rig, settle } from "./support.ts";

const person = (name: string, role: string) => ({
  id: `id-${name}`,
  name,
  kind: "human",
  role,
  roles: [],
});
const members = (r: Rig, ms: unknown[]) =>
  r.event({ e: "members", project: "P", members: page(ms) });

test("reopening an agent DM hides its devices until read again", () => {
  const [r] = boardsRig([group("G", "ops"), builderDm()]);
  openDm(r);
  devicesAs(r, deviceGens(r.asked())[0] ?? 0, { ok: true, value: devicesOf(["ram7"]) });
  expect(dmDevices(r.desk)?.ok).toBe(true);
  const ops = r.desk.sidebar()?.groups[0];
  if (ops === undefined) throw new Error("no group");
  open(r.desk, ops);
  openDm(r);
  expect(dmDevices(r.desk)).toBeUndefined();
});

test("Resume from the DM is asked once until its read comes", () => {
  const [r] = boardsRig([builderDm()]);
  openDm(r);
  viewAs(r, viewGens(r.asked())[0] ?? 0, { ok: true, value: agentView("alex", true) });
  r.click("resume-agent");
  const [a] = acts(r);
  expect(r.find("resume-agent")?.textContent).toBe("Resuming…");
  r.click("resume-agent");
  expect(acts(r)).toEqual([]);
  viewAs(r, a?.[1] ?? 0, { ok: true, value: agentView("alex", false) });
  expect(r.find("agent-paused")).toBeNull();
});

test("offline, the profile's devices hide and a late reply never shows them", () => {
  const [r] = boardsRig([builderDm()]);
  const [, [, gd]] = profile(r, agentView("bob", false), { ok: true, value: devicesOf(["ram7"]) });
  r.click("revoke-D0");
  r.event({ e: "connection", offline: { until: r.shell.now() + 60_000, why: "down" } });
  expect(shownDevices(r.desk)).toBeUndefined();
  expect(r.desk.boards.profile?.confirm).toBeUndefined();
  devicesAs(r, gd, { ok: true, value: devicesOf(["ram7"]) });
  expect(shownDevices(r.desk)).toBeUndefined();
  // Not shown its devices, not the owner: no Pause either.
  expect(r.find("Pause")).toBeNull();
});

test("a removal asked before a reconnect is asked again", () => {
  const [r] = boardsRig();
  r.click("you");
  const g = r.asked().find((c) => c.c === "you");
  const lists: [unknown, unknown] = [
    { items: [{ id: "D1", name: "laptop", kind: "cli", last_seen_at: null, current: false }] },
    { items: [], unused_recovery_codes: 3 },
  ];
  r.event({
    e: "you",
    generation: g?.c === "you" ? g.generation : 0,
    result: { ok: true, value: lists },
  });
  r.click("remove-device:D1");
  r.event({ e: "projects", projects: [["P", "shop"]] });
  const again = r.asked().find((c) => c.c === "you");
  r.event({
    e: "you",
    generation: again?.c === "you" ? again.generation : 0,
    result: { ok: true, value: lists },
  });
  expect(r.find("remove-device:D1")?.textContent).toBe("Revoke");
  // While a removal is on its way, no other is confirmed.
  r.click("remove-device:D1");
  r.click("remove-device:D1");
  expect(r.asked().filter((c) => c.c === "you_act").length).toBe(1);
  r.click("remove-device:D1");
  expect(r.find("you-done")?.textContent).toBe("Waiting for the last change first.");
});

test("a member action supersedes a removal waiting to be confirmed", () => {
  const [r] = boardsRig();
  members(r, [person("alex", "owner"), person("bob", "member")]);
  r.click("settings");
  r.click("section-members");
  r.click("remove-member:id-bob");
  r.click("role-id-bob-admin");
  expect(r.find("remove-member:id-bob")?.textContent).toBe("Remove");
});

test("an invite never sends a role no longer given", () => {
  const [r] = boardsRig();
  members(r, [person("alex", "admin")]);
  r.click("settings");
  r.click("section-invites");
  r.click("invite-admin");
  members(r, [person("alex", "member")]);
  r.asked();
  r.click("invite-make");
  const c = r.asked().find((x) => x.c === "invite");
  expect(c?.c === "invite" && c.role).toBe("member");
});

test("a star not kept stays for this run through a later answer", async () => {
  const [r] = boardsRig();
  r.event({
    e: "projects",
    projects: [
      ["P", "shop"],
      ["Q", "lab"],
    ],
  });
  const host = withStarter(r);
  r.click("all-projects");
  host.starAnswer = { ok: false, why: "disk full" };
  r.click("star-P");
  await settle();
  host.starAnswer = { ok: true, value: ["Q"] };
  r.click("star-Q");
  await settle();
  expect([...r.desk.boards.favorites].sort()).toEqual(["P", "Q"]);
});

test("Use this CA file is asked once until the root answers", () => {
  const [r] = boardsRig();
  const asked: (string | undefined)[] = [];
  r.desk.onUseCa = (p) => void asked.push(p);
  r.desk.boards.show("servers");
  r.click("use-ca");
  r.click("use-ca");
  expect(asked.length).toBe(1);
  r.desk.caRefused("bad PEM");
  r.click("use-ca");
  expect(asked.length).toBe(2);
});

test("after a save took effect, the next one waits for the server's values", () => {
  const [r] = boardsRig();
  members(r, [person("alex", "owner")]);
  r.click("settings");
  const read = (g: number, files: string) =>
    r.event({
      e: "settings",
      project: "P",
      generation: g,
      result: {
        ok: true,
        value: [
          { messages: "forever", attachments: files },
          { mode: "warn", max_words: 25, locale: "en" },
        ],
      },
    });
  const first = r.asked().find((c) => c.c === "settings");
  read(first?.c === "settings" ? first.generation : 0, "90d");
  r.click("files-7d");
  r.click("settings-save");
  const save = r.asked().find((c) => c.c === "save_settings");
  const g = save?.c === "save_settings" ? save.generation : 0;
  r.event({ e: "settings_saved", project: "P", generation: g, retention: { kind: "saved" } });
  r.event({ e: "settings", project: "P", generation: g, result: { ok: false, why: "503" } });
  // Back to 90 days: against the old baseline that would be "Nothing changed".
  r.click("files-90d");
  r.click("settings-save");
  expect(r.asked().filter((c) => c.c === "save_settings")).toEqual([]);
  expect(r.find("settings-wait")?.textContent).toBe(
    "Reading what the server kept first; press Save again once it is read.",
  );
  // The save's own outcome stays said beside it.
  expect(r.find("settings-note")?.textContent).toBe("Saved.");
  r.desk.refresh();
  const again = r.asked().find((c) => c.c === "settings");
  read(again?.c === "settings" ? again.generation : 0, "7d");
  // The server's 7 days is the baseline now: 90 days is a change, sent.
  r.click("files-90d");
  r.click("settings-save");
  const sent = r.asked().filter((c) => c.c === "save_settings");
  expect(sent.length).toBe(1);
  expect(sent[0]?.c === "save_settings" && sent[0].retention).toEqual({ attachments: "90d" });
});

test("the starter settles every keep when the network process stops", async () => {
  let deliver: (m: FromHost) => void = () => {};
  let fail = false;
  const s = new HostStarter({
    send: () => {
      if (fail) throw new Error("pipe closed");
    },
    onMessage: (f) => {
      deliver = f;
    },
  });
  const pending = s.keepAppearance("light");
  deliver({ k: "stopped", why: "The network side stopped." });
  expect(await pending).toEqual({ ok: false, why: "The network side stopped." });
  expect(await s.keepAppearance("dark")).toEqual({ ok: false, why: "The network side stopped." });
  // A send that throws takes no place in the queue.
  const t = new HostStarter({
    send: () => {
      if (fail) throw new Error("pipe closed");
    },
    onMessage: (f) => {
      deliver = f;
    },
  });
  fail = true;
  expect(await t.keepAppearance("light")).toEqual({ ok: false, why: "pipe closed" });
  fail = false;
  const next = t.keepAppearance("dark");
  deliver({ k: "appearance_kept", result: { ok: true, value: null } });
  expect(await next).toEqual({ ok: true, value: null });
});
