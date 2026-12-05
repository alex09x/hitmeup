/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board tools of `hmu mcp` against a real server, as the agent builder:
// what it may read and do comes back as JSON, and what its rights do not
// allow is refused with the server's own code, as it is for the CLI.

import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { accountByUsername } from "@hitmeup/store/src/server/accounts.ts";
import { EXIT_AUTH, EXIT_ERROR, EXIT_OK } from "../src/index.ts";
import type { Harness } from "./harness.ts";
import { keyOf, ok, shop } from "./hosting.ts";
import { type Json, mcp, mcpBetween, okOf, refusedWith } from "./mcp-board-support.ts";

setDefaultTimeout(60_000);

const S = ["-p", "shop"];

/**
 * Project shop: builder is in #dev with alex and bob, not in #ops. Request
 * site (#dev) is building; site#1 is in review (bob built it), site#2 in
 * Backlog; request hid is in #ops. Returns bob's token.
 */
async function board(): Promise<[Harness, string]> {
  const h = await shop();
  const bob = await h.tokenFor("bob");
  const acc = accountByUsername(h.srv.db, "bob");
  if (acc === null) throw new Error("no bob");
  h.srv.addProjectMember(keyOf(h).project_id, acc, "member");
  await ok(h, [...S, "group", "new", "dev", "--members", "builder,bob"]);
  await ok(h, [...S, "group", "new", "ops"]);
  await ok(h, [...S, "request", "new", "#ops", "Hidden", "--code", "hid"]);
  await ok(h, [...S, "request", "new", "#dev", "Site", "--code", "site"]);
  await ok(h, [...S, "request", "move", "site", "shaping"]);
  const spec = join(h.configDir(), "SPEC.md");
  writeFileSync(spec, "Goal: one page.\n");
  await ok(h, [...S, "request", "spec", "site", "--file", spec]);
  await ok(h, [...S, "request", "move", "site", "building", "--if-rev", "3"]);
  await ok(h, [...S, "ticket", "new", "site", "Page", "-c", "one h1"]);
  await ok(h, [...S, "ticket", "new", "site", "Cards"]);
  await ok(h, [...S, "ticket", "move", "site#1", "ready"]);
  expect(await h.runAs(bob, [...S, "ticket", "take", "site#1"])).toBe(EXIT_OK);
  expect(await h.runAs(bob, [...S, "ticket", "move", "site#1", "review"])).toBe(EXIT_OK);
  h.out.take();
  return [h, bob];
}

const rev = async (h: Harness, name: string) =>
  Number((await okOf(h, "ticket_show", { name })).rev);

test("the read tools give what the CLI shows, as JSON, to the agent that may see it", async () => {
  const [h] = await board();
  const b = await okOf(h, "board", {});
  const codes = (b.requests as Json[]).map((r) => r.code);
  // hid is in #ops, where builder is not: it is not on its board.
  expect(codes).toEqual(["site"]);
  const cli = JSON.parse(await ok(h, ["--as", "shop/builder", "--json", "board"])) as Json;
  expect(cli).toEqual(b);
  const listed = await okOf(h, "request_list", {});
  expect((listed.items as Json[]).map((r) => r.code)).toEqual(["site"]);
  const site = await okOf(h, "request_show", { code: "site" });
  expect([site.code, site.state]).toEqual(["site", "building"]);
  expect((site.tickets as Json[]).map((t) => t.name)).toEqual(["site#1", "site#2"]);
  const t = await okOf(h, "ticket_show", { name: "site#1" });
  expect([t.name, t.state]).toEqual(["site#1", "review"]);
  const all = await okOf(h, "ticket_list", {});
  expect((all.requests as Json[]).length).toBe(1);
  const one = await okOf(h, "ticket_list", { request: "SITE" });
  expect((one.requests as Json[]).map((r) => r.code)).toEqual(["site"]);
  expect((await okOf(h, "ticket_list", { request: "none" })).requests).toEqual([]);
  expect(await okOf(h, "waiting", {})).toEqual({ items: [] });
  // The same call refused by the server: the Request of a chat the agent is not in.
  expect(await refusedWith(h, "request_show", { code: "hid" })).toBe("address.not_found");
});

test("what rights hide from the agent is hidden in every read tool, as it is for the CLI", async () => {
  const [h] = await board();
  // hid is built in #ops, where builder is not: a person sees all, the agent sees site only.
  const spec = join(h.configDir(), "HID.md");
  writeFileSync(spec, "Goal: secret.\n");
  await ok(h, [...S, "request", "move", "hid", "shaping"]);
  await ok(h, [...S, "request", "spec", "hid", "--file", spec]);
  await ok(h, [...S, "request", "move", "hid", "building", "--if-rev", "3"]);
  await ok(h, [...S, "ticket", "new", "hid", "Secret"]);
  const person = JSON.parse(await ok(h, ["--json", ...S, "board"])) as Json;
  expect((person.requests as Json[]).map((r) => r.code).sort()).toEqual(["hid", "site"]);
  const codes = (v: Json) => (v.requests as Json[]).map((r) => r.code);
  expect(codes(await okOf(h, "board", {}))).toEqual(["site"]);
  expect(codes(await okOf(h, "ticket_list", {}))).toEqual(["site"]);
  expect(codes(await okOf(h, "ticket_list", { request: "hid" }))).toEqual([]);
  const listed = await okOf(h, "request_list", {});
  expect((listed.items as Json[]).map((r) => r.code)).toEqual(["site"]);
  expect(await refusedWith(h, "request_show", { code: "hid" })).toBe("address.not_found");
  expect(await refusedWith(h, "ticket_show", { name: "hid#1" })).toBe("address.not_found");
  // The CLI, as the same agent, is refused the same.
  const as = ["--as", "shop/builder", ...S];
  expect(await h.run([...as, "ticket", "show", "hid#1"])).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("address.not_found");
  // What waits for a person (site#1 in review) is not told to the agent.
  const w = JSON.parse(await ok(h, ["--json", ...S, "waiting"])) as Json;
  expect(JSON.stringify(w.items)).toContain("site#1");
  expect(await okOf(h, "waiting", {})).toEqual({ items: [] });
});

test("request_new works for a chat the agent is in and is refused for another", async () => {
  const [h] = await board();
  const made = await okOf(h, "request_new", { chat: "#dev", title: "Blog", code: "blog" });
  expect([made.code, made.state, made.created_by]).toEqual(["blog", "inbox", "builder"]);
  const inbox = await okOf(h, "request_list", { state: "inbox" });
  expect((inbox.items as Json[]).map((r) => r.code)).toEqual(["blog"]);
  expect(await refusedWith(h, "request_new", { chat: "#ops", title: "x" })).toBe(
    "address.not_found",
  );
});

test("what rights keep from an agent is refused with the server's code", async () => {
  const [h] = await board();
  const r1 = await rev(h, "site#1");
  const site = await okOf(h, "request_show", { code: "site" });
  const rr = Number(site.rev);
  // Only a person, or a Coordinator, writes a spec or a Ticket.
  expect(await refusedWith(h, "request_spec", { code: "site", spec: "S", if_rev: rr })).toBe(
    "scope.forbidden",
  );
  expect(await refusedWith(h, "ticket_new", { request: "site", title: "More" })).toBe(
    "scope.forbidden",
  );
  expect(await refusedWith(h, "ticket_edit", { name: "site#2", title: "Cards 2" })).toBe(
    "scope.forbidden",
  );
  // Only a person answers a plan, returns a draft, accepts or returns a Ticket.
  expect(
    await refusedWith(h, "request_answer", {
      code: "site",
      round: 1,
      if_rev: rr,
      recommended: true,
    }),
  ).toBe("scope.forbidden");
  expect(await refusedWith(h, "request_return", { code: "site", if_rev: rr, note: "n" })).toBe(
    "scope.forbidden",
  );
  expect(await refusedWith(h, "request_move", { code: "site", to: "cancelled" })).toBe(
    "work.move_refused",
  );
  expect(await refusedWith(h, "ticket_accept", { name: "site#1", if_rev: r1 })).toBe(
    "work.move_refused",
  );
  expect(await refusedWith(h, "ticket_return", { name: "site#1", if_rev: r1, note: "n" })).toBe(
    "work.move_refused",
  );
  // A Ticket that is Ready (a person moved it): taking it is still not the agent's right.
  expect(await refusedWith(h, "ticket_move", { name: "site#2", to: "ready" })).toBe(
    "work.move_refused",
  );
  await ok(h, [...S, "ticket", "move", "site#2", "ready"]);
  expect(await refusedWith(h, "ticket_take", { name: "site#2" })).toBe("work.move_refused");
  // Nothing was changed by any of them.
  expect(await rev(h, "site#1")).toBe(r1);
  expect((await okOf(h, "request_show", { code: "site" })).rev).toBe(rr);
});

test("the CLI is refused where the tool is, and a wrong revision is work.stale in both", async () => {
  const [h] = await board();
  const r1 = await rev(h, "site#1");
  // The same call as the same agent from the command line.
  const as = ["--as", "shop/builder", ...S];
  expect(await h.run([...as, "ticket", "accept", "site#1", "--if-rev", String(r1)])).toBe(
    EXIT_ERROR,
  );
  expect(h.err.take()).toContain("work.move_refused");
  expect(await refusedWith(h, "ticket_accept", { name: "site#1", if_rev: r1 })).toBe(
    "work.move_refused",
  );
  // A revision that is not the Ticket's now.
  expect(await refusedWith(h, "ticket_accept", { name: "site#1", if_rev: r1 + 5 })).toBe(
    "work.stale",
  );
  expect(await refusedWith(h, "ticket_return", { name: "site#1", if_rev: r1 - 1, note: "n" })).toBe(
    "work.stale",
  );
  expect(await refusedWith(h, "request_move", { code: "site", to: "building", if_rev: 1 })).toBe(
    "work.stale",
  );
  expect(await refusedWith(h, "ticket_move", { name: "site#2", to: "queue", if_rev: 99 })).toBe(
    "work.stale",
  );
  // A negative revision goes to the server as the CLI sends it: stale, not a schema refusal.
  expect(await refusedWith(h, "ticket_accept", { name: "site#1", if_rev: -1 })).toBe("work.stale");
  // Empty text and profile clear them, as for the CLI: the schema lets them through to the
  // server, which refuses this agent by rights.
  expect(await refusedWith(h, "ticket_edit", { name: "site#2", text: "", profile: "" })).toBe(
    "scope.forbidden",
  );
  // What the CLI needs said is said for the tool too, as a usage error.
  expect(await refusedWith(h, "ticket_move", { name: "site#2", to: "queue" })).toBe("client.usage");
  expect(await refusedWith(h, "ticket_show", { name: "site" })).toBe("client.usage");
  // And a call with several results keeps their order and their own errors.
  const calls: [string, unknown][] = [
    ["ticket_show", { name: "site#2" }],
    ["ticket_accept", { name: "site#1", if_rev: r1 }],
    ["ticket_show", { name: "site#1" }],
  ];
  const out = await mcp(h, calls);
  expect(out.map((o) => ("ok" in o ? "ok" : "err"))).toEqual(["ok", "err", "ok"]);
});

test("board, waiting, request_list and ticket_list are refused when the agent's rights are gone", async () => {
  const [h] = await board();
  // A live member is never refused a read (rights only narrow what it sees), so
  // the refusal is the server turning the agent away once it is paused: the
  // session cannot go on, as for the CLI (exit code 3), with the server's code.
  const pause = async () => {
    await ok(h, [...S, "agent", "pause", "builder"]);
  };
  const calls: [string, Json][] = [
    ["board", {}],
    ["waiting", {}],
    ["request_list", {}],
    ["ticket_list", {}],
  ];
  for (const call of calls) {
    await expect(mcpBetween(h, pause, [call])).rejects.toMatchObject({
      code: EXIT_AUTH,
      errorCode: "auth.invalid",
    });
    await ok(h, [...S, "agent", "resume", "builder"]);
  }
  // The CLI as the same agent is refused the same way.
  await pause();
  expect(await h.run(["--as", "shop/builder", ...S, "board"])).toBe(EXIT_AUTH);
  h.err.take();
});

test("local checks match the CLI: answer without choices, empty optional notes, empty arrays", async () => {
  const [h] = await board();
  const r1 = await rev(h, "site#1");
  // request_answer with neither choices nor recommended is refused before any request.
  expect(await refusedWith(h, "request_answer", { code: "site", round: 1, if_rev: 1 })).toBe(
    "client.usage",
  );
  // An empty optional note reaches the server as no note: a wrong revision is work.stale.
  expect(await refusedWith(h, "ticket_accept", { name: "site#1", if_rev: r1 + 5, note: "" })).toBe(
    "work.stale",
  );
  expect(
    await refusedWith(h, "ticket_move", { name: "site#2", to: "queue", if_rev: 99, note: "" }),
  ).toBe("work.stale");
  expect(
    await refusedWith(h, "request_move", { code: "site", to: "building", if_rev: 1, note: "" }),
  ).toBe("work.stale");
  // A required note stays non-empty.
  expect(await refusedWith(h, "ticket_return", { name: "site#1", if_rev: r1, note: "" })).toBe(
    "request.invalid",
  );
  // Empty arrays of ticket_edit are refused, and the message says what to do.
  const out = await mcp(h, [
    ["ticket_edit", { name: "site#2", criteria: [] }],
    ["ticket_edit", { name: "site#2", blocked_by: [] }],
  ]);
  const text = out.map((o) => JSON.stringify(o));
  expect(text.every((t) => t.includes('"err"'))).toBe(true);
  expect(text[0]).toContain("cannot be made empty");
  expect(text[1]).toContain("no_blocks");
});

test("the published schemas refuse what the tools refuse: empty required text", async () => {
  const [h] = await board();
  expect(await refusedWith(h, "ticket_edit", { name: "site#2", title: "" })).toBe(
    "request.invalid",
  );
  expect(await refusedWith(h, "ticket_new", { request: "site", title: "" })).toBe(
    "request.invalid",
  );
  expect(await refusedWith(h, "ticket_new", { request: "site", title: "T", criteria: [""] })).toBe(
    "request.invalid",
  );
});
