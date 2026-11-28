/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The boards' fences from the second OCR review: what nothing will answer
// is said, never "Loading…"; a first trace that failed is said; reopening
// the DM releases a Resume it replaced; a choice made while a save is read
// back survives that read; the CA file asked stays in its field; a desk
// sends nothing once the network process stopped; a closed desk stops
// following the system's theme.

import { expect, test } from "bun:test";
import type { FromHost } from "../src/host.ts";
import { open } from "../src/ui/desk-newdm.ts";
import { profile as profileOf, shownDevices } from "../src/ui/desk-profile.ts";
import { settingsDraft } from "../src/ui/desk-settings.ts";
import { HostStarter } from "../src/ui/starter.ts";
import {
  acts,
  agentView,
  builderDm,
  deviceGens,
  devicesAs,
  devicesOf,
  inDm,
  load,
  openDm,
  tracedAs,
  traces,
  viewAs,
  viewGens,
} from "./agent-support.ts";
import { boardsRig } from "./boards-support.ts";
import { group, page } from "./support.ts";

test("a profile nothing can read says the network side stopped", () => {
  const [r] = boardsRig([builderDm()]);
  r.stopped = true;
  r.desk.boards.openProfile("P", "id-builder");
  const p = profileOf(r.desk);
  expect(p?.ok === false && p.why).toContain("network side stopped");
  const v = shownDevices(r.desk);
  expect(v?.ok === false && v.why).toContain("network side stopped");
});

test("a first trace that failed is said, never 'nothing traced'", () => {
  const [r] = boardsRig([builderDm()]);
  load(r, [inDm("M1", 1, ["alex", "human"], "rebuild")]);
  openDm(r);
  const [t] = traces(r.asked());
  tracedAs(r, "M1", t?.[1] ?? 0, { ok: false, why: "503" });
  expect(r.find("request-stale")?.textContent).toBe("Could not read the trace; trying again. 503");
  expect(r.find("no-request")).toBeNull();
});

test("a Resume stays asked across another chat and a rediscovery until its own read comes", () => {
  const [r] = boardsRig([group("G", "ops"), builderDm()]);
  openDm(r);
  viewAs(r, viewGens(r.asked())[0] ?? 0, { ok: true, value: agentView("alex", true) });
  r.click("resume-agent");
  const [a] = acts(r);
  const ops = r.desk.sidebar()?.groups[0];
  if (ops === undefined) throw new Error("no group");
  open(r.desk, ops);
  openDm(r);
  // A fresh read (still paused) comes before the action's: no second Resume yet.
  viewAs(r, viewGens(r.asked()).at(-1) ?? 0, { ok: true, value: agentView("alex", true) });
  expect(r.find("resume-agent")?.textContent).toBe("Resuming…");
  r.click("resume-agent");
  expect(acts(r)).toEqual([]);
  // The action's own read ends the wait.
  viewAs(r, a?.[1] ?? 0, { ok: true, value: agentView("alex", true) });
  expect(r.find("resume-agent")?.textContent).toBe("Resume builder");
  // Asked again, then the projects are found again (the event stream, not the commands):
  // still waited for, and its own read still ends the wait.
  r.click("resume-agent");
  const [b] = acts(r);
  r.event({ e: "projects", projects: [["P", "shop"]] });
  expect(r.desk.boards.resumes.size).toBe(1);
  // No competing view read while the Resume is on its way: its own read is the view.
  expect(viewGens(r.asked())).toEqual([]);
  viewAs(r, b?.[1] ?? 0, { ok: true, value: agentView("alex", false) });
  expect(r.desk.boards.resumes.size).toBe(0);
  expect(r.find("agent-paused")).toBeNull();
});

test("offline, the DM's devices hide and a reply asked before never shows them", () => {
  const [r] = boardsRig([builderDm()]);
  openDm(r);
  const g = deviceGens(r.asked())[0] ?? 0;
  r.event({ e: "connection", offline: { until: r.shell.now() + 60_000, why: "down" } });
  devicesAs(r, g, { ok: true, value: devicesOf(["ram7"]) });
  expect(r.find("device-ram7")).toBeNull();
});

test("a redrawn button keeps the keyboard's focus", () => {
  const [r] = boardsRig();
  r.click("all-projects");
  (r.find("open-P") as HTMLElement).focus();
  r.desk.draw();
  expect((r.doc.activeElement as HTMLElement | null)?.dataset.test).toBe("open-P");
});

test("a choice made while a save is read back survives that read", () => {
  const [r] = boardsRig();
  const me = { id: "id-alex", name: "alex", kind: "human", role: "owner", roles: [] };
  r.event({ e: "members", project: "P", members: page([me]) });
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
  // 90 days again (the old baseline), then the read-back: kept as chosen.
  r.click("files-90d");
  r.click("settings-save");
  r.desk.refresh();
  const again = r.asked().find((c) => c.c === "settings");
  read(again?.c === "settings" ? again.generation : 0, "7d");
  expect(settingsDraft(r.desk)?.files).toBe("90d");
  // The wait is over; the save's outcome stays.
  expect(r.find("settings-wait")).toBeNull();
  expect(r.find("settings-note")?.textContent).toBe("Saved.");
});

test("a value clicked again or typed while a save is read back is kept, and Cancel forgets it", () => {
  const [r] = boardsRig();
  const me = { id: "id-alex", name: "alex", kind: "human", role: "owner", roles: [] };
  r.event({ e: "members", project: "P", members: page([me]) });
  r.click("settings");
  const read = (g: number, mode: string, words: number) =>
    r.event({
      e: "settings",
      project: "P",
      generation: g,
      result: {
        ok: true,
        value: [
          { messages: "forever", attachments: "90d" },
          { mode, max_words: words, locale: "en" },
        ],
      },
    });
  const first = r.asked().find((c) => c.c === "settings");
  read(first?.c === "settings" ? first.generation : 0, "off", 25);
  (r.find("settings-words") as HTMLInputElement).value = "30";
  r.click("settings-save");
  const save = r.asked().find((c) => c.c === "save_settings");
  const g = save?.c === "save_settings" ? save.generation : 0;
  r.event({ e: "settings_saved", project: "P", generation: g, style: { kind: "saved" } });
  r.event({ e: "settings", project: "P", generation: g, result: { ok: false, why: "503" } });
  // Off clicked again (already shown), 25 typed back: both kept through the read.
  r.click("mode-off");
  const words = r.find("settings-words") as HTMLInputElement;
  words.value = "25";
  words.dispatchEvent(new r.win.Event("input") as unknown as Event);
  r.desk.refresh();
  const again = r.asked().find((c) => c.c === "settings");
  read(again?.c === "settings" ? again.generation : 0, "warn", 30);
  expect([settingsDraft(r.desk)?.mode, settingsDraft(r.desk)?.max_words]).toEqual(["off", "25"]);
  r.click("settings-cancel");
  expect(r.desk.boards.settings?.touched.size).toBe(0);
});

test("the CA file asked stays in its field until the root answers", () => {
  const [r] = boardsRig();
  r.desk.onUseCa = () => {};
  r.desk.boards.show("servers");
  r.click("use-ca");
  expect((r.find("ca-path") as HTMLInputElement).readOnly).toBe(true);
  r.desk.caRefused("bad PEM");
  expect((r.find("ca-path") as HTMLInputElement).readOnly).toBe(false);
});

test("a desk sends nothing once the network process stopped", () => {
  const sent: unknown[] = [];
  let deliver: (m: FromHost) => void = () => {};
  const s = new HostStarter({
    send: (m) => void sent.push(m),
    onMessage: (f) => {
      deliver = f;
    },
  });
  const port = s.desk({ server: "https://h", username: "alex", device_id: "D" });
  port.send({ c: "retry_now" });
  deliver({ k: "stopped", why: "gone" });
  expect(() => port.send({ c: "retry_now" })).toThrow("gone");
  expect(sent.length).toBe(2);
});

test("a closed desk stops following the system's theme", () => {
  const [r] = boardsRig();
  const q = r.win.matchMedia("(prefers-color-scheme: light)");
  let added = 0;
  let removed = 0;
  const add = q.addEventListener.bind(q);
  const remove = q.removeEventListener.bind(q);
  r.win.matchMedia = (() => q) as typeof r.win.matchMedia;
  q.addEventListener = ((...a: Parameters<typeof add>) => {
    added += 1;
    add(...a);
  }) as typeof q.addEventListener;
  q.removeEventListener = ((...a: Parameters<typeof remove>) => {
    removed += 1;
    remove(...a);
  }) as typeof q.removeEventListener;
  r.desk.setAppearance("system");
  expect(added).toBe(1);
  r.desk.close();
  expect(removed).toBe(1);
});

test("a project's settings with a save on its way come back as they were after another project's", () => {
  const [r] = boardsRig();
  r.event({
    e: "projects",
    projects: [
      ["P", "shop"],
      ["Q", "lab"],
    ],
  });
  const me = { id: "id-alex", name: "alex", kind: "human", role: "owner", roles: [] };
  r.event({ e: "members", project: "P", members: page([me]) });
  r.desk.boards.openSettings("P", "agents");
  const first = r.asked().find((c) => c.c === "settings");
  r.event({
    e: "settings",
    project: "P",
    generation: first?.c === "settings" ? first.generation : 0,
    result: {
      ok: true,
      value: [
        { messages: "forever", attachments: "90d" },
        { mode: "warn", max_words: 25, locale: "en" },
      ],
    },
  });
  r.click("section-messages");
  r.click("files-7d");
  r.click("settings-save");
  const save = r.asked().find((c) => c.c === "save_settings");
  const g = save?.c === "save_settings" ? save.generation : 0;
  r.desk.boards.openSettings("Q", "invites");
  r.event({ e: "settings_saved", project: "P", generation: g, retention: { kind: "saved" } });
  r.desk.boards.openSettings("P", "agents");
  // The save's outcome reached P's settings while Q's were shown, and its read-back counts.
  expect(r.desk.boards.settings?.note).toBe("Saved.");
  r.event({
    e: "settings",
    project: "P",
    generation: g,
    result: {
      ok: true,
      value: [
        { messages: "forever", attachments: "7d" },
        { mode: "warn", max_words: 25, locale: "en" },
      ],
    },
  });
  expect(r.desk.boards.settings?.was?.files).toBe("7d");
  expect(r.desk.boards.settings?.unverified).toBe(false);
});

test("a device read answered while offline is not shown", () => {
  const [r] = boardsRig([builderDm()]);
  openDm(r);
  r.event({ e: "connection", offline: { until: r.shell.now() + 60_000, why: "down" } });
  r.desk.refresh();
  const g = deviceGens(r.asked()).at(-1) ?? 0;
  devicesAs(r, g, { ok: true, value: devicesOf(["ram7"]) });
  expect(r.find("device-ram7")).toBeNull();
});

test("connected again, the devices offline hid are read again at once", () => {
  const [r] = boardsRig([builderDm()]);
  openDm(r);
  r.event({ e: "connection", offline: { until: r.shell.now() + 60_000, why: "down" } });
  r.asked();
  r.event({ e: "connection" });
  const g = deviceGens(r.asked()).at(-1);
  expect(g).toBeDefined();
  devicesAs(r, g ?? 0, { ok: true, value: devicesOf(["ram7"]) });
  expect(r.find("device-ram7")).not.toBeNull();
});

test("the starter answers every request on its way, and every later one, when the process stops", async () => {
  let deliver: (m: FromHost) => void = () => {};
  const s = new HostStarter({
    send: () => {},
    onMessage: (f) => {
      deliver = f;
    },
  });
  const star = s.star("P", true);
  const staged = s.stageCa("/etc/ca.pem");
  deliver({ k: "stopped", why: "gone" });
  expect(await star).toEqual({ ok: false, why: "gone" });
  const st = await staged;
  expect(st.result).toEqual({ ok: false, why: "gone" });
  expect(await st.commit()).toEqual({ ok: false, why: "gone" });
  expect(await s.star("Q", true)).toEqual({ ok: false, why: "gone" });
});

test("every open desk is told when the process stops; a stopped one is not", () => {
  let deliver: (m: FromHost) => void = () => {};
  const s = new HostStarter({
    send: () => {},
    onMessage: (f) => {
      deliver = f;
    },
  });
  const heard: [string, unknown][] = [];
  const one = s.desk({ server: "https://h.example", username: "alex", device_id: "D1" });
  one.onEvent((e) => heard.push(["one", e]));
  const two = s.desk({ server: "https://h.example", username: "alex", device_id: "D1" });
  two.onEvent((e) => heard.push(["two", e]));
  two.stop();
  deliver({ k: "stopped", why: "gone" });
  expect(heard).toEqual([["one", { e: "status", line: "the network side stopped" }]]);
});

test("settings kept aside come back with Make an invite free, an earlier visit's invite unshown", () => {
  const [r] = boardsRig();
  r.event({
    e: "projects",
    projects: [
      ["P", "shop"],
      ["Q", "lab"],
    ],
  });
  const me = { id: "id-alex", name: "alex", kind: "human", role: "owner", roles: [] };
  r.event({ e: "members", project: "P", members: page([me]) });
  r.desk.boards.openSettings("P", "invites");
  const read = r.asked().find((c) => c.c === "settings");
  r.event({
    e: "settings",
    project: "P",
    generation: read?.c === "settings" ? read.generation : 0,
    result: {
      ok: true,
      value: [
        { messages: "forever", attachments: "90d" },
        { mode: "warn", max_words: 25, locale: "en" },
      ],
    },
  });
  // A save and an invite on their way, then another project's settings.
  r.click("invite-make");
  r.click("section-messages");
  r.click("files-7d");
  r.click("settings-save");
  const inv = r.asked().find((c) => c.c === "invite");
  r.desk.boards.openSettings("Q", "invites");
  r.desk.boards.openSettings("P", "invites");
  expect(r.desk.boards.settings?.saving).toBe(true);
  expect(r.desk.boards.settings?.inviting).toBe(false);
  const made = { url: "https://h/invite/x", role: "member", expires_at: "2026-11-24T10:00:00Z" };
  r.event({
    e: "invited",
    project: "P",
    generation: inv?.c === "invite" ? inv.generation : 0,
    result: { ok: true, value: made },
  });
  expect(r.find("invite-url")).toBeNull();
  expect(r.find("invite-make")?.textContent).toBe("Make an invite");
});

test("the agent panel opened over the transcript makes what it covers inert", () => {
  const [r] = boardsRig([builderDm()]);
  r.win.matchMedia = ((q: string) => ({
    matches: q.includes("max-width"),
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof r.win.matchMedia;
  openDm(r);
  r.click("agent-panel-toggle");
  const main = r.desk.el.querySelector(".main") as HTMLElement | null;
  expect(main?.inert).toBe(true);
  r.click("agent-panel-toggle");
  expect((r.desk.el.querySelector(".main") as HTMLElement | null)?.inert).toBe(false);
});
