/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A message menu's actions and the Projects board's commands against a real
// server (crates/hitmeup-desktop tests/bridge_menu.rs and
// bridge_projects.rs): an ask's results read by its question; a message
// pinned, then unpinned, as the server's message says after, a missing one
// refused; a deletion of a message not loaded said by its id; projects made
// (once per key) and joined by an invite link, then listed; a taken name and
// a bad invite say why; a busy creation is not asked again inside the
// server's wait.

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { admin, messages } from "@hitmeup/client";
import { session } from "@hitmeup/desktop-core";
import { startTestHmud } from "@hitmeup/server/src/testing.ts";
import type { Event, Res } from "../src/protocol.ts";
import { TestProxy } from "./proxy.ts";
import { bridgeOf, cli, desktopOf } from "./server-support.ts";

setDefaultTimeout(60_000);
const srv = startTestHmud();
afterAll(() => srv.stop());
let seq = 0;
const fresh = () => {
  seq += 1;
  return desktopOf(srv, `me${seq}`, `menu${seq}`);
};
const post = async (s: Parameters<typeof session.clientOf>[0], pid: string, body: unknown) =>
  (
    (await admin.postJson(session.clientOf(s), `/v1/projects/${pid}/messages`, body)) as {
      message: { id: string };
    }
  ).message.id;

test("an ask's results are read by its question", async () => {
  const d = await fresh();
  srv.addProjectMember(d.pid, srv.createAccount(`mbob${seq}`), "member");
  const q = await post(d.s, d.pid, {
    chat: "#all",
    body: `@mbob${seq} ready for 2.4?`,
    collect: "2m",
  });
  const { b, event } = bridgeOf(d.s, d.dir);
  try {
    b.handle({ c: "results", project: d.pid, key: q, generation: 1 });
    const r = await event((e) => (e.e === "results" && e.generation === 1 ? e.result : undefined));
    if (!r.ok) throw new Error(r.why);
    const page = r.value as {
      question_id: string;
      closed_at: unknown;
      respondents: { principal: { name: string } }[];
    };
    expect(page.question_id).toBe(q);
    expect(page.closed_at).toBeNull();
    expect(page.respondents.map((x) => x.principal.name)).toEqual([`mbob${seq}`]);
  } finally {
    b.close();
  }
});

test("a message is pinned and unpinned", async () => {
  const d = await fresh();
  const id = await post(d.s, d.pid, { chat: "#all", body: "release 2.4 is cut" });
  const { b, event } = bridgeOf(d.s, d.dir);
  const pinned = (g: number) =>
    event((e) => (e.e === "pinned" && e.generation === g ? e.result : undefined));
  try {
    for (const [g, on] of [
      [1, true],
      [2, false],
    ] as const) {
      b.handle({ c: "pin", project: d.pid, message: id, on, generation: g });
      expect(await pinned(g)).toEqual({ ok: true, value: null });
      const m = (await messages.getMessage(session.clientOf(d.s), d.pid, id)) as {
        pinned: boolean;
      };
      expect(m.pinned).toBe(on);
    }
    b.handle({
      c: "pin",
      project: d.pid,
      message: "01NOSUCHMESSAGE0000000000",
      on: true,
      generation: 3,
    });
    const r = await pinned(3);
    expect(r.ok === false && r.why).not.toBe("");
  } finally {
    b.close();
  }
});

test("a deletion of a message not loaded is said by its id", async () => {
  const d = await fresh();
  const id = await post(d.s, d.pid, { chat: "#all", body: "to go" });
  const { b, event } = bridgeOf(d.s, d.dir);
  try {
    // Connected; no chat is opened, so no transcript holds it.
    await event((e) => (e.e === "connection" && e.offline === undefined ? true : undefined));
    await messages.remove(session.clientOf(d.s), d.pid, id);
    const gone = await event((e) =>
      e.e === "message_changed" && e.project === d.pid ? e.message : undefined,
    );
    expect(gone).toBe(id);
  } finally {
    b.close();
  }
});

const joined = (event: ReturnType<typeof bridgeOf>["event"]) =>
  event((e: Event): Res<[string, string]> | undefined =>
    e.e === "project_joined" ? e.result : undefined,
  );
const listed = (event: ReturnType<typeof bridgeOf>["event"], id: string) =>
  event((e) => (e.e === "projects" && e.projects.some(([p]) => p === id) ? true : undefined));

test("projects are made and joined, then listed", async () => {
  const d = await fresh();
  const carol = await cli(srv, srv.createAccount(`mcarol${seq}`));
  const lab = ((await admin.createProject(carol, `mlab${seq}`)) as { id: string }).id;
  const link = ((await admin.invite(carol, lab, "member")) as { url: string }).url;
  const { b, event } = bridgeOf(d.s, d.dir);
  const name = `ward${seq}`;
  try {
    b.handle({ c: "new_project", name: ` ${name} `, key: "K1" });
    const made = await joined(event);
    if (!made.ok) throw new Error(made.why);
    expect(made.value[1]).toBe(name);
    await listed(event, made.value[0]);
    // The same attempt again (its answer lost): the same project, once.
    b.handle({ c: "new_project", name: ` ${name} `, key: "K1" });
    expect(await joined(event)).toEqual(made);
    const mine = ((await admin.projects(session.clientOf(d.s))) as { items: { name: string }[] })
      .items;
    expect(mine.filter((p) => p.name === name).length).toBe(1);
    // A new attempt with the name taken: why not.
    b.handle({ c: "new_project", name, key: "K2" });
    const taken = await joined(event);
    expect(taken.ok === false && taken.why).not.toBe("");
    // The invite link, as given.
    b.handle({ c: "join_invite", invite: ` ${link} ` });
    expect(await joined(event)).toEqual({ ok: true, value: [lab, `mlab${seq}`] });
    await listed(event, lab);
    // A made-up invite: said for people.
    b.handle({ c: "join_invite", invite: "inv_nothing" });
    const bad = await joined(event);
    expect(bad.ok === false && bad.why).toContain("not valid");
  } finally {
    b.close();
  }
});

test("a busy creation is not asked again inside the server's wait", async () => {
  const d = await fresh();
  const proxy = new TestProxy(srv.url);
  proxy.refuse("POST /v1/projects HTTP", 503, "server.busy", 60);
  const { b, event } = bridgeOf({ ...d.s, server: proxy.url }, d.dir);
  try {
    b.handle({ c: "new_project", name: "ward", key: "K1" });
    const unsure = await event((e) => (e.e === "project_joined" ? e.uncertain : undefined));
    expect(unsure).toBe(true);
    b.handle({ c: "new_project", name: "ward", key: "K1" });
    await new Promise((r) => setTimeout(r, 1_500));
    expect(proxy.count("POST /v1/projects HTTP")).toBe(1);
  } finally {
    b.close();
    proxy.stop();
  }
});
