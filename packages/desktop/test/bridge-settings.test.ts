/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Settings board's commands against a real server (crates/hitmeup-desktop
// tests/bridge_settings.rs and bridge_you.rs): read, save what changed and
// read again; a member's save refused with why, the values staying; an invite
// made; saves of a project one at a time, each part reported; the account's
// devices (this one marked), another revoked and gone; a member's role changed
// and removed; account and member work done in the order asked.

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { admin, messages } from "@hitmeup/client";
import { session } from "@hitmeup/desktop-core";
import { startTestHmud } from "@hitmeup/server/src/testing.ts";
import type { Event } from "../src/protocol.ts";
import { TestProxy } from "./proxy.ts";
import { bridgeOf, cli, desktopOf } from "./server-support.ts";

setDefaultTimeout(60_000);
const srv = startTestHmud();
afterAll(() => srv.stop());
let seq = 0;
const fresh = () => {
  seq += 1;
  return desktopOf(srv, `se${seq}`, `set${seq}`);
};
type Ev = ReturnType<typeof bridgeOf>["event"];
type J = Record<string, unknown>;

const read = async (event: Ev, g: number): Promise<[J, J]> => {
  const r = await event((e) => (e.e === "settings" && e.generation === g ? e.result : undefined));
  if (!r.ok) throw new Error(r.why);
  return r.value as [J, J];
};
const saved = (event: Ev, g: number) =>
  event((e) =>
    e.e === "settings_saved" && e.generation === g ? [e.retention, e.style] : undefined,
  );

test("settings are read, saved and refused to a member", async () => {
  const d = await fresh();
  const carol = await cli(srv, srv.createAccount(`secarol${seq}`));
  const lab = ((await admin.createProject(carol, `selab${seq}`)) as { id: string }).id;
  srv.addProjectMember(lab, d.acc, "member");
  const { b, event } = bridgeOf(d.s, d.dir);
  try {
    b.handle({ c: "settings", project: d.pid, generation: 1 });
    let [r, st] = await read(event, 1);
    expect(r.messages).toBe("forever");
    expect(typeof st.max_words).toBe("number");
    b.handle({
      c: "save_settings",
      project: d.pid,
      generation: 2,
      retention: { attachments: "30d" },
      style: { max_words: 20, locale: "en" },
    });
    expect(await saved(event, 2)).toEqual([{ kind: "saved" }, { kind: "saved" }]);
    [r, st] = await read(event, 2);
    expect([r.attachments, st.max_words, st.locale]).toEqual(["30d", 20, "en"]);
    // A member's save: refused, said; the values stay as they were.
    b.handle({ c: "save_settings", project: lab, generation: 3, retention: { messages: "7d" } });
    const [rr, ss] = await saved(event, 3);
    expect((rr as { kind: string } | undefined)?.kind).toBe("refused");
    expect(ss).toBeUndefined();
    [r] = await read(event, 3);
    expect(r.messages).toBe("forever");
    // An invite.
    b.handle({ c: "invite", project: d.pid, role: "member", generation: 4 });
    const made = await event((e) =>
      e.e === "invited" && e.generation === 4 ? e.result : undefined,
    );
    if (!made.ok) throw new Error(made.why);
    expect((made.value as J).url).toContain("/invite/");
    expect((made.value as J).role).toBe("member");
  } finally {
    b.close();
  }
});

test("saves of a project go one at a time and parts are reported", async () => {
  const d = await fresh();
  const proxy = new TestProxy(srv.url);
  // Each retention write is slow; the style write is refused (busy).
  proxy.delay(`PUT /v1/projects/${d.pid}/retention`, 300);
  proxy.refuse(`PUT /v1/projects/${d.pid}/style`, 503, "server.busy", 1);
  const { b, event } = bridgeOf({ ...d.s, server: proxy.url }, d.dir);
  try {
    // A (1d) from a first visit, B (30d) from a later one, asked at once.
    b.handle({ c: "save_settings", project: d.pid, generation: 1, retention: { messages: "1d" } });
    b.handle({
      c: "save_settings",
      project: d.pid,
      generation: 2,
      retention: { messages: "30d" },
      style: { max_words: 20 },
    });
    expect(await saved(event, 1)).toEqual([{ kind: "saved" }, undefined]);
    const [r, st] = await saved(event, 2);
    expect(r).toEqual({ kind: "saved" });
    expect((st as { kind: string } | undefined)?.kind).toBe("unknown");
    // B's write came after A's write AND its read-back.
    const lines = proxy.lines();
    const at = (p: string, n: number) =>
      lines.map((l, i) => [l, i] as const).filter(([l]) => l.includes(p))[n]?.[1] ?? -1;
    const ret = `/v1/projects/${d.pid}/retention`;
    const [aPut, bPut, aBack] = [at(`PUT ${ret}`, 0), at(`PUT ${ret}`, 1), at(`GET ${ret}`, 0)];
    expect(aPut < aBack && aBack < bPut).toBe(true);
    const [last] = await read(event, 2);
    expect(last.messages).toBe("30d");
  } finally {
    b.close();
    proxy.stop();
  }
});

const you = async (event: Ev, g: number): Promise<[J[], J]> => {
  const r = await event((e) => (e.e === "you" && e.generation === g ? e.result : undefined));
  if (!r.ok) throw new Error(r.why);
  const [devices, keys] = r.value as [{ items: J[] }, J];
  return [devices.items, keys];
};
const acted = (event: Ev, g?: number) =>
  event((e: Event) =>
    e.e === "member_acted" && (g === undefined || e.generation === g) ? e.result : undefined,
  );

test("devices are listed and revoked, members changed and removed", async () => {
  const d = await fresh();
  // alex also signed in on a laptop (a second device).
  await cli(srv, d.acc);
  const bob = srv.addProjectMember(d.pid, srv.createAccount(`sebob${seq}`), "member");
  const { b, event } = bridgeOf(d.s, d.dir);
  try {
    b.handle({ c: "you", generation: 1 });
    const [items, keys] = await you(event, 1);
    expect(items.length).toBeGreaterThanOrEqual(2);
    expect(items.filter((x) => x.current === true).length).toBe(1);
    expect(Array.isArray(keys.items)).toBe(true);
    const other = String(items.find((x) => x.current !== true)?.id);
    b.handle({ c: "you_act", act: { act: "revoke_device", device: other }, generation: 2 });
    expect(
      await event((e) => (e.e === "you_acted" && e.generation === 2 ? e.result : undefined)),
    ).toEqual({ ok: true, value: null });
    const [after] = await you(event, 2);
    expect(after.some((x) => x.id === other)).toBe(false);
    // bob made an admin; the members come again with it.
    b.handle({
      c: "member_act",
      project: d.pid,
      member: bob,
      act: { act: "role", role: "admin" },
      generation: 10,
    });
    expect(await acted(event)).toEqual({ ok: true, value: null });
    await event((e) =>
      e.e === "members" &&
      e.project === d.pid &&
      (e.members as { items: J[] }).items.some((m) => m.id === bob && m.role === "admin")
        ? true
        : undefined,
    );
    // Removed.
    b.handle({
      c: "member_act",
      project: d.pid,
      member: bob,
      act: { act: "remove" },
      generation: 11,
    });
    expect(await acted(event)).toEqual({ ok: true, value: null });
  } finally {
    b.close();
  }
});

test("account and member work is done in the order asked", async () => {
  const d = await fresh();
  await cli(srv, d.acc);
  const bob = srv.addProjectMember(d.pid, srv.createAccount(`sebob${seq}`), "member");
  const proxy = new TestProxy(srv.url);
  proxy.delay("DELETE /v1/me/devices", 300);
  proxy.delay("PATCH /v1/projects", 300);
  const { b, event } = bridgeOf({ ...d.s, server: proxy.url }, d.dir);
  try {
    b.handle({ c: "you", generation: 1 });
    const [items] = await you(event, 1);
    const other = String(items.find((x) => x.current !== true)?.id);
    // The revoke (slow), then a read asked at once: the read shows it gone.
    b.handle({ c: "you_act", act: { act: "revoke_device", device: other }, generation: 2 });
    b.handle({ c: "you", generation: 3 });
    const [after] = await you(event, 3);
    expect(after.some((x) => x.id === other)).toBe(false);
    // admin (slow) then member, asked at once: bob ends a member.
    b.handle({
      c: "member_act",
      project: d.pid,
      member: bob,
      act: { act: "role", role: "admin" },
      generation: 4,
    });
    b.handle({
      c: "member_act",
      project: d.pid,
      member: bob,
      act: { act: "role", role: "member" },
      generation: 5,
    });
    expect((await acted(event, 5)).ok).toBe(true);
    const ms = (await messages.getJson(session.clientOf(d.s), `/v1/projects/${d.pid}/members`)) as {
      items: J[];
    };
    expect(ms.items.find((m) => m.id === bob)?.role).toBe("member");
  } finally {
    b.close();
    proxy.stop();
  }
});
