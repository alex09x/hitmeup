/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The AgentDM and AgentProfile boards' data against a real server
// (crates/hitmeup-desktop tests/bridge_agent.rs and bridge_agent_wait.rs):
// the trace of the viewer's request to an agent; the agent's devices given to
// its owner and a project admin, refused (with why) to anyone else; its view,
// paused by its owner; a busy trace or devices read waits the server's time
// however often it is asked, the desk told how long.

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { admin, type Client, messages } from "@hitmeup/client";
import { session } from "@hitmeup/desktop-core";
import { startTestHmud } from "@hitmeup/server/src/testing.ts";
import type { Event } from "../src/protocol.ts";
import { TestProxy } from "./proxy.ts";
import { bridgeOf, cli, desktopOf } from "./server-support.ts";

setDefaultTimeout(60_000);
const srv = startTestHmud();
afterAll(() => srv.stop());
let seq = 0;
type J = Record<string, unknown>;

const agentIn = async (c: Client, project: string, name: string) =>
  ((await admin.createAgent(c, project, { name })) as { id: string }).id;

test("a request is traced and devices are the owner's", async () => {
  seq += 1;
  const d = await desktopOf(srv, `ag${seq}`, `agshop${seq}`);
  const alex = session.clientOf(d.s);
  // alex owns the shop, so its builder; carol's lab has a tester alex can DM.
  const builder = await agentIn(alex, d.pid, "builder");
  const carol = await cli(srv, srv.createAccount(`agcarol${seq}`));
  const lab = ((await admin.createProject(carol, `aglab${seq}`)) as { id: string }).id;
  srv.addProjectMember(lab, d.acc, "member");
  const tester = await agentIn(carol, lab, "tester");
  const sent = (await messages.send(alex, d.pid, {
    chat: "dm:@builder",
    body: "rebuild arm64",
  })) as { message: { id: string } };
  const message = sent.message.id;
  const { b, event } = bridgeOf(d.s, d.dir);
  const viewed = (id: string) =>
    event((e) => (e.e === "agent" && e.agent === id ? e.view : undefined));
  const devicesOf = (id: string) =>
    event((e) => (e.e === "agent_devices" && e.agent === id ? e.devices : undefined));
  try {
    b.handle({ c: "trace", project: d.pid, message, generation: 7 });
    const [generation, trace] = await event((e) =>
      e.e === "trace" && e.message === message ? [e.generation, e.trace] : undefined,
    );
    expect(generation).toBe(7);
    if (!trace.ok) throw new Error(trace.why);
    const row = (trace.value as { items: J[] }).items[0] as J;
    expect((row.recipient as J).id).toBe(builder);
    expect([row.attention, row.lease ?? null]).toEqual(["wake", null]);
    // The owner sees the devices (none enrolled); a member does not.
    b.handle({ c: "agent_devices", project: d.pid, agent: builder, generation: 1 });
    expect(await devicesOf(builder)).toEqual({ ok: true, value: { items: [] } });
    b.handle({ c: "agent_devices", project: lab, agent: tester, generation: 2 });
    expect(await devicesOf(tester)).toEqual({
      ok: false,
      why: "Only the agent's owner or a project admin sees its devices.",
    });
    // A project admin sees them too.
    const ward = ((await admin.createProject(carol, `agward${seq}`)) as { id: string }).id;
    srv.addProjectMember(ward, d.acc, "admin");
    const nurse = await agentIn(carol, ward, "nurse");
    b.handle({ c: "agent_devices", project: ward, agent: nurse, generation: 3 });
    expect(await devicesOf(nurse)).toEqual({ ok: true, value: { items: [] } });
    // The profile: its view; its owner pauses it and the view comes again, paused; a plain member is refused.
    b.handle({ c: "agent", project: d.pid, agent: builder, generation: 4 });
    let v = await viewed(builder);
    if (!v.ok) throw new Error(v.why);
    expect([(v.value as J).name, (v.value as J).paused, ((v.value as J).owner as J).name]).toEqual([
      "builder",
      false,
      `ag${seq}`,
    ]);
    b.handle({
      c: "agent_act",
      project: d.pid,
      agent: builder,
      act: { act: "pause" },
      generation: 5,
    });
    v = await viewed(builder);
    expect(v.ok && (v.value as J).paused).toBe(true);
    b.handle({ c: "agent_act", project: lab, agent: tester, act: { act: "pause" }, generation: 6 });
    const why = await event((e) =>
      e.e === "status" && e.line.includes("can do that") ? e.line : undefined,
    );
    expect(why).toBe("Only the agent's owner or a project admin can do that.");
    const t = await viewed(tester);
    expect(t.ok && (t.value as J).paused).toBe(false);
  } finally {
    b.close();
  }
});

/** "asked again in N s": N. */
const waitS = (why: string) => Number((why.split("again in ")[1] ?? "").replace(/ s\.$/, "")) || 0;

test("busy trace and devices reads wait the server's time", async () => {
  seq += 1;
  const d = await desktopOf(srv, `ag${seq}`, `agshop${seq}`);
  const alex = session.clientOf(d.s);
  const builder = await agentIn(alex, d.pid, "builder");
  const sent = (await messages.send(alex, d.pid, { chat: "dm:@builder", body: "go" })) as {
    message: { id: string };
  };
  const proxy = new TestProxy(srv.url);
  proxy.refuse("/trace HTTP", 503, "server.busy", 60);
  proxy.refuse("/devices HTTP", 429, "rate.limited", 60);
  const { b, event } = bridgeOf({ ...d.s, server: proxy.url }, d.dir);
  try {
    // Asked as the refreshes and a reopening would: the server once.
    for (let n = 1; n <= 4; n++) {
      b.handle({ c: "trace", project: d.pid, message: sent.message.id, generation: n });
      const t = await event((e: Event) =>
        e.e === "trace" && e.generation === n ? e.trace : undefined,
      );
      if (t.ok) throw new Error("refused");
      if (n > 1) expect(waitS(t.why)).toBeGreaterThanOrEqual(50);
      b.handle({ c: "agent_devices", project: d.pid, agent: builder, generation: n });
      const dv = await event((e: Event) =>
        e.e === "agent_devices" && e.generation === n ? e.devices : undefined,
      );
      if (dv.ok) throw new Error("refused");
      if (n > 1) expect(waitS(dv.why)).toBeGreaterThanOrEqual(50);
    }
    expect(proxy.count("/trace HTTP")).toBe(1);
    expect(proxy.count("/devices HTTP")).toBe(1);
  } finally {
    b.close();
    proxy.stop();
  }
});
