/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `ticket new` and `ticket edit` with `blocked_by` naming a Ticket of another
// Request of the project (in another group too, where the view counts it
// without naming it) work; a name of a Ticket of another project is refused
// with a clear message.

import { expect, test } from "bun:test";
import { building, get, post, reqMove, send, site, ticket } from "./board.ts";
import { webProfile } from "./runs.ts";
import { expectError } from "./support.ts";
import { type Json, ok, type Team, team } from "./team.ts";

const names = (v: Json) => (v.blocked_by as Json[]).map((b) => b.name);
const message = (e: Json) => String((e.error as Json).message);

/** Request `c` in group `chat`, taken to Building by alex, with one Ticket. */
async function other(t: Team, chat: string, c: string): Promise<void> {
  await ok(post(t, t.alex, "/requests", { chat, title: "The API", code: c }));
  await ok(reqMove(t, t.alex, c, "shaping"));
  const rev = (await get(t, t.alex, `/requests/${c}`)).rev;
  await ok(send(t, "PUT", t.alex, `/requests/${c}/spec`, { spec: "Goal: an API.", if_rev: rev }));
  await ok(reqMove(t, t.alex, c, "building"));
  await ok(post(t, t.alex, `/requests/${c}/tickets`, { title: "The endpoint" }));
}

test("c6: ticket new and edit wait for a Ticket of another Request of the project; another project's name is refused", async () => {
  const t = await team();
  await webProfile(t);
  await site(t);
  await building(t);
  // Another Request in the same group, and one in another group of the same project.
  await other(t, "#ops", "web");
  await ok(post(t, t.alex, "/groups", { name: "api", members: ["@bob"] }));
  await other(t, "#api", "api");

  const made = await ticket(t, { title: "Use the page", blocked_by: ["web#1"] });
  expect([made.name, made.state, names(made)]).toEqual(["site#1", "backlog", ["web#1"]]);
  // A blocker of another group is counted, not named, in this group's view.
  const outside = await ticket(t, { title: "Use the API", blocked_by: ["api#1"] });
  expect([outside.state, names(outside), outside.blocked_by_hidden]).toEqual(["backlog", [], 1]);

  // An edit names them too (site#3 waits in Backlog for site#1 first).
  const third = await ticket(t, { title: "Document it", blocked_by: ["site#1"] });
  const edited = await ok(
    send(t, "PATCH", t.alex, "/requests/site/tickets/3", {
      if_rev: third.rev,
      blocked_by: ["site#1", "web#1", "api#1"],
    }),
  );
  expect([names(edited).sort(), edited.blocked_by_hidden]).toEqual([["site#1", "web#1"], 1]);

  // A Ticket of another project on the same server is no Ticket of this one.
  const lab = await team(t.srv, "lab");
  await webProfile(lab);
  await other(lab, "#ops", "labs");
  const foreign = await expectError(
    await post(t, t.alex, "/requests/site/tickets", { title: "x", blocked_by: ["labs#1"] }),
    404,
    "address.not_found",
  );
  expect(message(foreign)).toContain("labs#1");
  expect(message(foreign)).toContain("this project");
  const now = await get(t, t.alex, "/requests/site/tickets/3");
  const refused = await expectError(
    await send(t, "PATCH", t.alex, "/requests/site/tickets/3", {
      if_rev: now.rev,
      blocked_by: ["labs#1"],
    }),
    404,
    "address.not_found",
  );
  expect(message(refused)).toContain("labs#1");
  const kept = await get(t, t.alex, "/requests/site/tickets/3");
  expect([names(kept).sort(), kept.blocked_by_hidden]).toEqual([["site#1", "web#1"], 1]);
});
