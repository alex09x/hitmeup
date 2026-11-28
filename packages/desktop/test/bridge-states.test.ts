/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The States board's network side against a real server
// (crates/hitmeup-desktop tests/bridge_states.rs): offline says until when it
// waits, and Retry now does not wait that long; a group is read and a member
// added to it; a busy group read waits as the server asks; an agent made, a
// second one of the same name refused; a replacing worker waits for the
// outbox its predecessor holds.

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { admin } from "@hitmeup/client";
import { session } from "@hitmeup/desktop-core";
import { startTestHmud } from "@hitmeup/server/src/testing.ts";
import type { Res } from "../src/protocol.ts";
import { TestProxy } from "./proxy.ts";
import { bridgeOf, desktopOf } from "./server-support.ts";

setDefaultTimeout(60_000);
const srv = startTestHmud();
afterAll(() => srv.stop());
let seq = 0;
const fresh = () => {
  seq += 1;
  return desktopOf(srv, `st${seq}`, `states${seq}`);
};

test("offline says until when and Retry now does not wait", async () => {
  const d = await fresh();
  const proxy = new TestProxy(srv.url);
  // The server is busy for a minute.
  proxy.refuse("GET /v1/me ", 503, "unavailable", 60);
  const { b, event } = bridgeOf({ ...d.s, server: proxy.url }, d.dir);
  try {
    const until = await event((e) =>
      e.e === "connection" && e.offline !== undefined ? e.offline.until : undefined,
    );
    expect(until - Date.now()).toBeGreaterThan(30_000);
    // Back, and asked to try now: connected long before that minute.
    proxy.allow();
    const asked = Date.now();
    b.handle({ c: "retry_now" });
    await event((e) => (e.e === "connection" && e.offline === undefined ? true : undefined));
    expect(Date.now() - asked).toBeLessThan(20_000);
  } finally {
    b.close();
    proxy.stop();
  }
});

test("a group is read and a member added to it", async () => {
  const d = await fresh();
  const bobAcc = srv.createAccount(`stbob${seq}`);
  const bob = srv.addProjectMember(d.pid, bobAcc, "member");
  const made = (await admin.postJson(session.clientOf(d.s), `/v1/projects/${d.pid}/groups`, {
    name: "release",
  })) as { id: string };
  const { b, event } = bridgeOf(d.s, d.dir);
  const ids = (v: unknown) => (v as { members: { id: string }[] }).members.map((m) => m.id);
  try {
    b.handle({ c: "group", project: d.pid, group: made.id, generation: 1 });
    const [view, added] = await event((e) =>
      e.e === "group" && e.generation === 1 ? [e.result, e.added] : undefined,
    );
    expect(added).toBeUndefined();
    expect(view.ok && ids(view.value).includes(bob)).toBe(false);
    b.handle({
      c: "group_add",
      project: d.pid,
      group: made.id,
      member: bob,
      name: "bob",
      generation: 2,
    });
    const [view2, added2] = await event((e) =>
      e.e === "group" && e.generation === 2 ? [e.result, e.added] : undefined,
    );
    expect(added2).toEqual({ ok: true, value: "bob" });
    expect(view2.ok && ids(view2.value).includes(bob)).toBe(true);
  } finally {
    b.close();
  }
});

test("a busy group read waits as the server asks", async () => {
  const d = await fresh();
  const proxy = new TestProxy(srv.url);
  proxy.refuse("/groups/G ", 503, "unavailable", 60);
  const { b, event } = bridgeOf({ ...d.s, server: proxy.url }, d.dir);
  try {
    for (const g of [1, 2]) {
      b.handle({ c: "group", project: d.pid, group: "G", generation: g });
      const r = await event((e) => (e.e === "group" && e.generation === g ? e.result : undefined));
      expect(r.ok).toBe(false);
    }
    expect(proxy.count("/groups/G ")).toBe(1);
  } finally {
    b.close();
    proxy.stop();
  }
});

test("an agent is made and a same name is refused", async () => {
  const d = await fresh();
  const { b, event } = bridgeOf(d.s, d.dir);
  try {
    for (const g of [1, 2])
      b.handle({ c: "create_agent", project: d.pid, name: " builder ", generation: g });
    // Both answers, and the members read again with the agent (in any order).
    const answers: (Res<[string, string]> | undefined)[] = [undefined, undefined];
    let listed = false;
    await event((e) => {
      if (e.e === "agent_created") answers[e.generation - 1] = e.result;
      else if (e.e === "members" && e.project === d.pid)
        listed ||= (e.members as { items: { name: string }[] }).items.some(
          (m) => m.name === "builder",
        );
      return listed && answers.every((a) => a !== undefined) ? true : undefined;
    });
    const first = answers[0];
    if (!first?.ok) throw new Error(JSON.stringify(first));
    expect(first.value[1]).toBe("builder");
    expect(first.value[0]).not.toBe("");
    const second = answers[1];
    expect(second?.ok === false && second.why).not.toBe("");
  } finally {
    b.close();
  }
});

test("a replacing worker waits for the outbox its predecessor holds", async () => {
  // Settings › Servers starts the new worker while the old one still holds this device's outbox.
  const d = await fresh();
  const old = bridgeOf(d.s, d.dir);
  await old.event((e) => (e.e === "outbox" && e.result.ok ? true : undefined));
  const next = bridgeOf(d.s, d.dir);
  try {
    // The old worker goes a moment later.
    await new Promise((r) => setTimeout(r, 300));
    old.b.close();
    const first = await next.event((e) => (e.e === "outbox" ? e.result : undefined));
    expect(first.ok).toBe(true);
  } finally {
    next.b.close();
  }
});
