/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Who sees and moves what on the board, refused Runs, and Requests of any
// length (hitmeup-server tests/work_rights.rs, work_refusals.rs and
// work_long_requests.rs).

import { expect, test } from "bun:test";
import { refused } from "@hitmeup/proto";
import { agent, code, create, enroll, key, session } from "./agent.ts";
import {
  BASE,
  building,
  get,
  go,
  post,
  reqMove,
  seat,
  send,
  site,
  thread,
  ticket,
} from "./board.ts";
import { allowed, claim, ready, runner, webProfile } from "./runs.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const message = (e: Json) => String((e.error as Json).message);

test("only who reads the group sees an item, and the table says who moves it", async () => {
  const t = await team();
  await site(t);
  // dave is not in #ops: the Request is not there for him.
  await expectError(
    await call(t.srv, "GET", `${BASE}/requests/site`, t.dave),
    404,
    "address.not_found",
  );
  expect((await get(t, t.dave, "/requests")).items).toEqual([]);
  expect((await get(t, t.dave, "/board")).requests).toEqual([]);
  await expectError(await reqMove(t, t.dave, "site", "shaping"), 404, "address.not_found");
  await expectError(
    await post(t, t.dave, "/requests", { chat: "#ops", title: "From outside" }),
    404,
    "address.not_found",
  );
  // An agent (its owner is in #ops, it has a seat): it may ask, not move.
  const builder = String((await session(t.srv, await agent(t, t.alex, "builder", 1))).token);
  await seat(t, "builder");
  const asked = await ok(
    post(t, builder, "/requests", { chat: "#ops", title: "Tests for the page", code: "tests" }),
  );
  expect(asked.created_by).toBe("builder");
  await expectError(await reqMove(t, builder, "site", "shaping"), 422, "work.move_refused");
  expect((await get(t, builder, "/waiting")).items).toEqual([]);
  // A coordinator shapes, writes the spec and Tickets; it never accepts.
  await ok(create(t, t.alex, { name: "lead", roles: ["coordinator"] }));
  const d2 = await enroll(t.srv, t.name, "lead", await code(t, t.alex, "lead"), key(2));
  const lead = String((await session(t.srv, d2)).token);
  await seat(t, "lead");
  const shaped = await ok(reqMove(t, lead, "site", "shaping"));
  const spec = { spec: "Goal: one page.", if_rev: shaped.rev };
  await expectError(
    await send(t, "PUT", builder, "/requests/site/spec", spec),
    403,
    "scope.forbidden",
  );
  await ok(send(t, "PUT", lead, "/requests/site/spec", spec));
  await webProfile(t);
  const tk = await ok(post(t, lead, "/requests/site/tickets", { title: "Write the page" }));
  expect(tk.name).toBe("site#1");
  expect(
    message(
      await expectError(await reqMove(t, lead, "site", "building"), 422, "work.move_refused"),
    ),
  ).toContain("person");
  // Not started before the spec is accepted; then the coordinator may.
  expect(
    message(await expectError(await go(t, lead, 1, "ready"), 422, "work.move_refused")),
  ).toContain("Building");
  await ok(reqMove(t, t.carol, "site", "building"));
  await ok(go(t, lead, 1, "ready"));
  await expectError(await go(t, lead, 1, "running"), 422, "work.move_refused");
  // Done is nobody's to say by hand.
  for (const to of ["done", "queue"])
    await expectError(await go(t, t.alex, 1, to), 422, "work.move_refused");
  const bad = await post(t, t.alex, "/requests/site/tickets/1/move", { to: "landed", if_rev: 1 });
  await expectError(bad, 400, "request.invalid");
});

test("a ticket waits for its blockers and a message moves nothing", async () => {
  const t = await team();
  await site(t);
  await building(t);
  await webProfile(t);
  await ticket(t, { title: "Tokens" });
  let second = await ticket(t, { title: "Cards", blocked_by: ["site#1"] });
  // site#1 has no blocker: Ready at once.
  expect(second.blocked_by).toEqual([{ name: "site#1", state: "ready" }]);
  expect(
    message(await expectError(await go(t, t.alex, 2, "ready"), 409, "work.blocked")),
  ).toContain("site#1");
  const unknown = await post(t, t.alex, "/requests/site/tickets", {
    title: "x",
    blocked_by: ["site#9"],
  });
  await expectError(unknown, 404, "address.not_found");
  // A circle is refused.
  const first = await get(t, t.alex, "/requests/site/tickets/1");
  const circle = { if_rev: first.rev, blocked_by: ["site#2"] };
  await expectError(
    await send(t, "PATCH", t.alex, "/requests/site/tickets/1", circle),
    422,
    "work.move_refused",
  );
  // The block taken away: it can start.
  second = await get(t, t.alex, "/requests/site/tickets/2");
  const free = { if_rev: second.rev, blocked_by: [], title: "Cards in the dark" };
  const edited = await ok(send(t, "PATCH", t.alex, "/requests/site/tickets/2", free));
  expect([edited.title, edited.blocked_by]).toEqual(["Cards in the dark", []]);
  await ok(go(t, t.alex, 2, "ready"));
  // Words in the thread that look like a move, and a line deleted by its writer: the board is as it was.
  const before = await get(t, t.alex, "/board");
  await ok(
    post(t, t.bob, "/messages", {
      chat: "#ops",
      body: "site#2: Ready → Accepted.",
      reply_to: edited.thread_id,
    }),
  );
  const lines = await get(t, t.alex, `/threads/${String(edited.thread_id)}`);
  const moved = (lines.items ?? []).find((m) => m.body === "site#2: Backlog → Ready.") as Json;
  await ok(call(t.srv, "DELETE", `${BASE}/messages/${String(moved.id)}`, t.alex));
  expect(await get(t, t.alex, "/board")).toEqual(before);
  expect(((await get(t, t.alex, "/requests/site/tickets/2")).log as Json[]).length).toBe(3);
  // A cancelled Request cancels its open Tickets, and then stays so.
  const gone = await ok(reqMove(t, t.alex, "site", "cancelled"));
  expect(gone.state).toBe("cancelled");
  expect((gone.tickets as Json[]).map((x) => x.state)).toEqual(["cancelled", "cancelled"]);
  await expectError(await reqMove(t, t.alex, "site", "shaping"), 422, "work.move_refused");
});

const REASONS = [
  "no enabled agent of another family than the build's (anthropic) may review it",
  "the openai weekly limit has 4 % left, under the floor of 10 %",
  "every agent that may take this work is over its weekly limit",
  "the agent codex-acp is not connected: no ACP answer",
  "the command of the agent claude awaits approval on the machine",
];

test("a refused run leaves the ticket waiting with the reason until one is taken", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [builder] = await runner(t, "builder", 1);
  expect((await get(t, t.alex, "/requests/site/tickets/1")).wait_reason).toBeNull();
  // More refusals than the failures that stop a Ticket: none counts.
  for (const [n, reason] of REASONS.entries()) {
    const run = (await ok(claim(t, builder, `c${n}`, list))).run as Json;
    expect((await get(t, t.alex, "/requests/site/tickets/1")).wait_reason).toBeNull();
    const end = await ok(
      post(t, builder, `/runs/${String(run.id)}/end`, {
        fence: run.fence,
        key: `e${n}`,
        failed: refused(reason),
      }),
    );
    expect([end.ticket_state, end.waits]).toEqual(["ready", null]);
    const tk = await get(t, t.alex, "/requests/site/tickets/1");
    expect([tk.wait_reason, tk.waits]).toEqual([reason, null]);
  }
  // An agent becomes available: the Run is taken and the reason is gone.
  expect((await ok(claim(t, builder, "last", list))).run).not.toBeNull();
  const tk = await get(t, t.alex, "/requests/site/tickets/1");
  expect([tk.state, tk.wait_reason]).toEqual(["running", null]);
});

test("an ordinary failure is no waiting reason and still counts", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [builder] = await runner(t, "builder", 1);
  let last: Json = {};
  for (const n of [0, 1, 2]) {
    const run = (await ok(claim(t, builder, `c${n}`, list))).run as Json;
    const body = { fence: run.fence, key: `e${n}`, failed: "the agent's program ended with 2" };
    last = await ok(post(t, builder, `/runs/${String(run.id)}/end`, body));
    expect((await get(t, t.alex, "/requests/site/tickets/1")).wait_reason).toBeNull();
  }
  // bf23b8a4: repeated failed Runs wait for the lead, not for a person.
  expect(last.waits).toBe("lead");
});

const make = (t: Team, title: string, text: string) =>
  ok(post(t, t.alex, "/requests", { chat: "#ops", title, text }));
const chars = (s: unknown) => [...String(s)].length;

test("a short title on one line is kept as it was", async () => {
  const t = await team();
  const exact = "a".repeat(120);
  let r = await make(t, `  ${exact}  `, "Its own text.");
  expect([r.title, r.text]).toEqual([exact, "Its own text."]);
  r = await make(t, "Shop page", "");
  expect([r.title, r.text, r.code]).toEqual(["Shop page", "", "shop"]);
});

test("a long line is cut at a word and kept whole as the text", async () => {
  const t = await team();
  const long = `Build ${"the landing page ".repeat(12).trimEnd()} done`;
  expect(chars(long)).toBeGreaterThan(120);
  let r = await make(t, long, "");
  const title = String(r.title);
  expect(chars(title)).toBeLessThanOrEqual(120);
  // Cut where a word ends: the line goes on with a space there.
  const head = title.slice(0, -1);
  expect(
    title.endsWith("…") && long.startsWith(head) && long.slice(head.length).startsWith(" "),
  ).toBe(true);
  expect(r.text).toBe(long);
  // The thread and the list use the title made.
  expect((await thread(t, t.alex, r.thread_id))[0]).toBe(`Request ${String(r.code)}: ${title}`);
  expect(((await get(t, t.alex, "/requests")).items?.[0] as Json).title).toBe(title);
  // One word with no space in it is cut at a character.
  const word = "é".repeat(200);
  r = await make(t, word, "");
  expect(chars(r.title)).toBe(120);
  expect(String(r.title).endsWith("…")).toBe(true);
  expect(r.text).toBe(word);
});

test("many lines make a title of the first and a text of them all", async () => {
  const t = await team();
  const sent = "Fix the login\nIt fails on Safari.\r\n\r\nSee the log.";
  let r = await make(t, `\n ${sent} \n`, "");
  expect([r.title, r.text]).toEqual(["Fix the login", sent]);
  r = await make(t, "Only a head\rand a tail", "");
  expect([r.title, r.text]).toEqual(["Only a head", "Only a head\rand a tail"]);
  // A first line too long is cut, the rest is kept.
  const long = `${"word ".repeat(40).trimEnd()}\nsecond line`;
  r = await make(t, long, "");
  expect(String(r.title).endsWith("word…")).toBe(true);
  expect(chars(r.title)).toBeLessThanOrEqual(120);
  expect(r.text).toBe(long);
});

test("a text sent with a split title follows after an empty line", async () => {
  const t = await team();
  const long = "x ".repeat(100).trimEnd();
  let r = await make(t, long, "  More words.  ");
  expect(r.text).toBe(`${long}\n\nMore words.`);
  r = await make(t, "Head\nbody", "Tail");
  expect([r.title, r.text]).toEqual(["Head", "Head\nbody\n\nTail"]);
  // A repeat with the same key is the same Request.
  const body = JSON.stringify({ chat: "#ops", title: long, text: "More words." });
  const made: unknown[] = [];
  for (const status of [201, 200]) {
    const res = await t.srv.send(`${BASE}/requests`, {
      method: "POST",
      headers: {
        "Hmu-Version": "1",
        "Idempotency-Key": "k-long-1",
        authorization: `Bearer ${t.alex}`,
        "content-type": "application/json",
      },
      body,
    });
    expect(res.status).toBe(status);
    made.push(((await res.json()) as Json).id);
  }
  expect(made[0]).toBe(made[1]);
});

test("a text longer than the bound is refused and nothing is made", async () => {
  const t = await team();
  // At the bound exactly, it is taken.
  const r = await make(t, `Head\n${"y".repeat(16_000 - 5)}`, "");
  expect(chars(r.text)).toBe(16_000);
  const before = ((await get(t, t.alex, "/requests")).items ?? []).length;
  // One over, in the title alone or with the text.
  for (const [title, text] of [
    [`Head\n${"y".repeat(16_000 - 4)}`, ""],
    [`Head\n${"y".repeat(8_000)}`, "z".repeat(8_000)],
  ] as const) {
    const e = await expectError(
      await post(t, t.alex, "/requests", { chat: "#ops", title, text }),
      400,
      "request.invalid",
    );
    expect(message(e)).toContain("together");
    expect(message(e)).toContain("16000");
  }
  // A short title with a text too long: refused as before.
  const e = await expectError(
    await post(t, t.alex, "/requests", { chat: "#ops", title: "Short", text: "t".repeat(16_001) }),
    400,
    "request.invalid",
  );
  expect(message(e)).toContain("`text`");
  expect(((await get(t, t.alex, "/requests")).items ?? []).length).toBe(before);
});
