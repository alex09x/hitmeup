/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The API calls against a local server that records what it gets: paths,
// query strings and bodies as the Rust client sends them, and the
// device-code login as it polls.

import { afterAll, describe, expect, test } from "bun:test";
import { AGENT_LIMITS_PATH } from "@hitmeup/proto";
import {
  admin,
  Client,
  type ClientError,
  login,
  messages,
  putAgentLimits,
  work,
} from "../src/index.ts";

interface Seen {
  method: string;
  url: string;
  body: unknown;
  key: string | null;
}
const seen: Seen[] = [];
let polls = 0;
const account = { id: "A", username: "u", display_name: "U", created_at: "t" };
const device = {
  id: "D",
  name: "n",
  client: "c",
  kind: "cli",
  created_at: "t",
  last_seen_at: null,
  current: true,
};
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    const text = await req.text();
    seen.push({
      method: req.method,
      url: u.pathname + u.search,
      body: text === "" ? undefined : JSON.parse(text),
      key: req.headers.get("Idempotency-Key"),
    });
    if (u.pathname === "/v1/auth/device") {
      return Response.json({
        device_code: "dc",
        user_code: "ABCD-EFGH",
        verification_url: "https://x",
        interval_s: 0,
        expires_in_s: 600,
      });
    }
    if (u.pathname === "/v1/auth/device/token") {
      polls += 1;
      if (polls === 1) {
        const e = { code: "auth.pending", message: "Waiting.", retry_after_s: 3 };
        return Response.json({ error: e }, { status: 428 });
      }
      if (polls === 2) {
        const e = { code: "auth.slow_down", message: "Slower.", retry_after_s: 7 };
        return Response.json({ error: e }, { status: 429 });
      }
      if (polls === 3) return Response.json({ token: "hmu_t", device, account });
      return Response.json({ error: { code: "auth.denied", message: "No." } }, { status: 403 });
    }
    if (req.method === "DELETE") return new Response(null, { status: 204 });
    if (u.pathname.endsWith("/owner-seat")) {
      return Response.json({ outcome: "given", agent: "builder", group: { id: "G", name: "ops" } });
    }
    return Response.json({ ok: true });
  },
});
afterAll(() => server.stop(true));
const c = new Client(`http://127.0.0.1:${server.port}`).withToken("t");
const last = () => seen.at(-1) as Seen;

describe("API calls", () => {
  test("messages: paths are encoded, keys and queries are sent", async () => {
    await messages.send(c, "shop", { to: "#ops", body: "hi" }, "k-1");
    expect(last()).toMatchObject({ method: "POST", url: "/v1/projects/shop/messages", key: "k-1" });
    await messages.inbox(c, { attention: "wake", project: "a b", limit: 5, active: true });
    expect(last().url).toBe(
      "/v1/inbox?state=unacked&attention=wake&project=a%20b&limit=5&active=true",
    );
    await messages.inbox(c, { all: true });
    expect(last().url).toBe("/v1/inbox?state=all");
    await messages.chat(c, "shop", "#ops", 42);
    expect(last().url).toBe("/v1/projects/shop/chats/%23ops/messages?limit=50&before=42");
    await messages.delivery(c, "shop", "D1", "ack");
    expect(last()).toMatchObject({ method: "POST", url: "/v1/projects/shop/deliveries/D1/ack" });
    await messages.pin(c, "shop", "M1", false);
    expect(last()).toMatchObject({ method: "DELETE", url: "/v1/projects/shop/messages/M1/pin" });
    expect(await messages.remove(c, "shop", "M1")).toBeUndefined();
    expect(await messages.edit(c, "shop", "M1", "new")).toEqual({ ok: true });
    expect(last().body).toEqual({ body: "new" });
  });

  test("admin and board calls send the Rust bodies", async () => {
    await admin.createProject(c, "shop", "once");
    expect(last()).toMatchObject({ url: "/v1/projects", body: { name: "shop" }, key: "once" });
    await admin.putGroupMember(c, "shop", "#ops", "@bob", "admin");
    expect(last()).toMatchObject({
      method: "PUT",
      url: "/v1/projects/shop/groups/%23ops/members/%40bob",
      body: { role: "admin" },
    });
    await admin.pauseAgent(c, "shop", "bot", false);
    expect(last().url).toBe("/v1/projects/shop/agents/bot/resume");
    await admin.serviceToken(c, "shop", "bot", ["read:#ops"], true);
    expect(last().body).toEqual({ scope: ["read:#ops"], rotate: true });
    await work.ticketMove(c, "shop", "site", 2, { to: "ready", ifRev: 7 });
    expect(last()).toMatchObject({
      url: "/v1/projects/shop/requests/site/tickets/2/move",
      body: { to: "ready", if_rev: 7, note: null },
    });
    await work.requestList(c, "shop", "inbox,shaping");
    expect(last().url).toBe("/v1/projects/shop/requests?state=inbox%2Cshaping");
  });

  test("the agents' limits report is PUT to AGENT_LIMITS_PATH", async () => {
    const report = {
      at: 1_700_000_000,
      agents: {
        claude: {
          runs_24h: { total: 0, by_role: { build: 0, fix: 0, review: 0 }, by_project: {} },
        },
      },
    };
    await putAgentLimits(c, report);
    expect(last()).toMatchObject({ method: "PUT", url: AGENT_LIMITS_PATH, body: report });
  });

  test("give-seat posts the agent and answers with a typed reply", async () => {
    const r = await admin.giveOwnerSeat(c, "shop", "#ops", "builder");
    expect(last()).toMatchObject({
      method: "POST",
      url: "/v1/projects/shop/groups/%23ops/owner-seat",
      body: { agent: "builder" },
    });
    const outcome: "given" | "unchanged" = r.outcome;
    expect([outcome, r.agent, r.group.name]).toEqual(["given", "builder", "ops"]);
  });

  test("a device-code login waits as the server says, then gets its token once", async () => {
    const start = await login.startLogin(c, "laptop");
    expect(last().body).toEqual({ client: c.clientName, device_name: "laptop", kind: "cli" });
    const waits: number[] = [];
    const done = await login.finishLogin(c, start, async (ms) => {
      waits.push(ms);
    });
    expect(waits).toEqual([1000, 3000, 7000]);
    expect(done.token).toBe("hmu_t");
    let denied: unknown;
    try {
      await login.pollLogin(c, "dc");
    } catch (e) {
      denied = e;
    }
    expect((denied as ClientError).code).toBe("auth.denied");
  });
});
