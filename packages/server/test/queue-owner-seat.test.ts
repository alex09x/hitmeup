/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The stand case: the only Queue agent is dave's, and dave has no seat in
// #ops. The Ticket view and the Team listing say why and who may mend it;
// give-seat mends it and the Queue takes the Ticket.

import { expect, test } from "bun:test";
import { code, create, enroll, key } from "./agent.ts";
import { get, send } from "./board.ts";
import { accepted, take } from "./queue.ts";
import { allowed, ready, runner, tokenOf } from "./runs.ts";
import { type Json, ok, type Team, team } from "./team.ts";

const ticket1 = (t: Team) => get(t, t.alex, "/requests/site/tickets/1");

/** An accepted Ticket whose Queue agent `lander` is dave's; dave has left #ops. */
async function stand(): Promise<{ t: Team; auth: string }> {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  await t.join("ops", "dave", "member");
  await ok(create(t, t.dave, { name: "lander" }));
  const d = await enroll(t.srv, t.name, "lander", await code(t, t.dave, "lander"), key(2));
  await t.join("ops", "lander", "member");
  await ok(send(t, "PUT", t.alex, `/queue/devices/lander/${d.device_id}`, { repo: "web" }));
  await t.leave("ops", "dave");
  // The device's next poll finds no owner seat and parks the Ticket.
  const auth = await tokenOf(t, d);
  expect(await ok(take(t, auth, "park"))).toEqual({ entry: null, batch: [] });
  return { t, auth };
}

const give = (t: Team, who: string) =>
  send(t, "POST", who, "/groups/ops/owner-seat", { agent: "lander" });

test("the Ticket view carries the owner, the group and the fix; give-seat clears it", async () => {
  const { t, auth } = await stand();
  const v = await ticket1(t);
  expect([v.state, v.queue]).toEqual(["accepted", "no_group_device"]);
  expect(v.queue_blocker).toMatchObject({
    agent_name: "lander",
    owner_name: "dave",
    group_name: "ops",
    role: "none",
    needed_role: "member",
    fix: "give_seat",
    command: "hmu group give-seat ops lander",
  });
  // The Queue does not take it while the owner has no seat.
  expect(await ok(take(t, auth, "early"))).toEqual({ entry: null, batch: [] });
  expect((await ticket1(t)).state).toBe("accepted");

  expect((await ok(give(t, t.alex))).outcome).toBe("given");
  const after = await ticket1(t);
  expect(after.queue_blocker).toBeNull();
  expect(((await ok(take(t, auth, "late"))).entry as Json).name).toBe("site#1");
  expect((await ticket1(t)).state).toBe("queue");
});

test("the Team listing marks the seat and says whether the caller may give it", async () => {
  const { t } = await stand();
  const seatOf = (v: Json) =>
    (v.seats as Json[]).find((s) => s.agent === "lander" && s.role === "queue") as Json;
  const admin = seatOf(await get(t, t.alex, "/team"));
  expect(admin.owner_seat).toMatchObject([
    { owner_name: "dave", group_name: "ops", fix: "give_seat", can_give: true },
  ]);
  const other = seatOf(await get(t, t.carol, "/team"));
  expect(other.owner_seat).toMatchObject([{ fix: "give_seat", can_give: false }]);
  // Once the owner has a seat, the mark is gone.
  await ok(give(t, t.alex));
  expect(seatOf(await get(t, t.alex, "/team")).owner_seat).toBeUndefined();
});
