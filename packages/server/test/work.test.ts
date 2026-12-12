/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board over the API (hitmeup-server tests/work.rs): a Request and its
// Tickets are made and moved by hand; every change is a line in the item's
// thread; an old or repeated operation changes nothing.

import { expect, test } from "bun:test";
import { TEXT_MAX } from "@hitmeup/proto";
import { BASE, building, get, go, post, site, thread, ticket } from "./board.ts";
import { webProfile } from "./runs.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, team } from "./team.ts";

test("a Request goes through the board by hand, and every change is a line", async () => {
  const t = await team();
  const r = await site(t);
  expect([r.code, r.state, r.chat, r.created_by]).toEqual(["site", "inbox", "#ops", "alex"]);
  const waiting = await get(t, t.alex, "/waiting");
  expect(((waiting.items?.[0] as Json).do as string[])[0]).toBe(
    "hmu -p shop request move site shaping",
  );
  await building(t);
  await webProfile(t);
  const r2 = await get(t, t.alex, "/requests/site");
  expect([r2.state, r2.accepted_spec_rev]).toEqual(["building", 1]);
  expect(await thread(t, t.bob, r2.thread_id)).toEqual([
    "Request site: Site: a landing page",
    "site: Inbox → Shaping.",
    "site: spec written (revision 1).",
    "site: Shaping → Building.",
  ]);
  const tk = await ticket(t, {
    title: "Write the page",
    criteria: ["index.html opens", "it has one h1"],
  });
  // A Ticket made in a building Request with no blocker is Ready at once.
  expect([tk.name, tk.state]).toEqual(["site#1", "ready"]);
  expect((tk.criteria as Json[])[1]).toEqual({ id: "c2", text: "it has one h1" });
  expect((await ok(go(t, t.carol, 1, "running"))).holder).toBe("carol");
  const rev = await ok(go(t, t.carol, 1, "review"));
  expect([rev.waits, rev.holder]).toEqual(["person", null]);
  const names = ((await get(t, t.alex, "/waiting")).items ?? [])
    .map((i) => i.name)
    .filter((x) => typeof x === "string");
  expect(names).toEqual(["site#1"]);
  const back = { to: "ready", if_rev: rev.rev, note: "The h1 is missing." };
  const fix = await ok(post(t, t.alex, "/requests/site/tickets/1/move", back));
  // 370b1210: a person's return with a note starts the fix-round count again.
  expect([fix.purpose, fix.fix_round]).toEqual(["fix", 0]);
  await ok(go(t, t.carol, 1, "running"));
  await ok(go(t, t.carol, 1, "review"));
  const done = await ok(go(t, t.alex, 1, "accepted"));
  expect(done.state).toBe("accepted");
  expect((await get(t, t.alex, "/waiting")).items).toEqual([]);
  expect(await thread(t, t.bob, done.thread_id)).toEqual([
    "Ticket site#1: Write the page",
    "site#1: Ready → Running, held by @carol.",
    "site#1: Running → Review.",
    "site#1: Review → Ready for a fix. The h1 is missing.",
    "site#1: Ready → Running, held by @carol.",
    "site#1: Running → Review.",
    "site#1: Review → Accepted.",
  ]);
  const log = done.log as Json[];
  // 370b1210: the person's return with a note adds a count_restarted line.
  expect(log.length).toBe(8);
  expect((log[3] as Json).note).toBe("The h1 is missing.");
  // The board has it all.
  const b = await get(t, t.bob, "/board");
  expect((((b.requests as Json[])[0] as Json).tickets as Json[])[0]?.name).toBe("site#1");
  // A line wakes nobody: bob has them, every one passive.
  const items = (await ok(call(t.srv, "GET", "/v1/inbox", t.bob))).items ?? [];
  expect(items.length).toBeGreaterThanOrEqual(12);
  expect(
    items.every((i) => i.attention === "passive" && (i.message as Json).kind === "event"),
  ).toBe(true);
});

test("an old or repeated operation changes nothing", async () => {
  const t = await team();
  const r = await site(t);
  const old = { to: "shaping", if_rev: r.rev };
  await ok(post(t, t.alex, "/requests/site/move", old));
  // The same request again: decided on a revision that is gone.
  const e = await expectError(await post(t, t.alex, "/requests/site/move", old), 409, "work.stale");
  expect(e.error.refetch).toBe(true);
  const now = await get(t, t.alex, "/requests/site");
  expect([now.state, now.rev, (now.log as Json[]).length]).toEqual(["shaping", 2, 2]);
  expect((await thread(t, t.alex, now.thread_id)).length).toBe(2);
  // A create sent twice with its key makes one Request.
  const body = { chat: "#ops", title: "Shop page" };
  const made: unknown[] = [];
  for (const status of [201, 200]) {
    const res = await t.srv.send(`${BASE}/requests`, {
      method: "POST",
      headers: {
        "Hmu-Version": "1",
        "Idempotency-Key": "k-shop-1",
        authorization: `Bearer ${t.alex}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(status);
    made.push(((await res.json()) as Json).id);
  }
  expect(made[0]).toBe(made[1]);
  expect((await get(t, t.alex, "/requests")).items?.length).toBe(2);
  // The same title again gets its own code.
  expect((await ok(post(t, t.alex, "/requests", body))).code).toBe("shop2");
  await expectError(
    await post(t, t.alex, "/requests", { chat: "#ops", title: "x", code: "SITE" }),
    409,
    "name.taken",
  );
});

test("a long note on a return is kept whole", async () => {
  const t = await team();
  await site(t);
  await building(t);
  await webProfile(t);
  await ticket(t, { title: "Write the page", criteria: ["index.html opens"] });
  await ok(go(t, t.carol, 1, "running"));
  const rev = await ok(go(t, t.carol, 1, "review"));
  const note = "Keep the footer and say why. ".repeat(60).trimEnd();
  expect([...note].length).toBeGreaterThan(1000);
  const fix = await ok(
    post(t, t.alex, "/requests/site/tickets/1/move", { to: "ready", if_rev: rev.rev, note }),
  );
  expect(fix.note).toBe(note);
  expect((await get(t, t.alex, "/requests/site/tickets/1")).note).toBe(note);
});

test("a long criterion is kept, and only more than a text is refused", async () => {
  const t = await team();
  await site(t);
  await building(t);
  await webProfile(t);
  const long = "The page names its reader and says why. ".repeat(30).trimEnd();
  const tk = await ticket(t, { title: "Write the page", criteria: [long] });
  expect(((tk.criteria as Json[])[0] as Json).text).toBe(long);
  const over = "x".repeat(TEXT_MAX + 1);
  await expectError(
    await post(t, t.alex, "/requests/site/tickets", { title: "Too much", criteria: [over] }),
    400,
    "request.invalid",
  );
});
