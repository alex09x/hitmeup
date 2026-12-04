/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Ticket the Queue holds because its agent's owner has no seat: `ticket
// show` and the queue marks name the owner, the group and the command.

import { expect, test } from "bun:test";
import * as fmt from "../src/work-fmt.ts";

const blocker = {
  agent_name: "lander",
  owner_name: "dave",
  group_name: "ops",
  role: "none",
  needed_role: "member",
  fix: "give_seat",
  command: "hmu group give-seat ops lander",
};
const ticket = {
  name: "site#1",
  state: "accepted",
  title: "Ship it",
  rev: 3,
  queue: "no_group_device",
  queue_problem: "No Queue device may act in this group.",
  queue_blocker: blocker,
};
const SAY = "owner dave has no seat in group ops, run `hmu group give-seat ops lander`";

test("ticket show names the owner, the group and the give-seat command", () => {
  const out = fmt.ticket(ticket);
  expect(out).toContain(SAY);
  expect(out).toContain("Queue: lander may not act: ");
  expect(out).not.toContain("No Queue device may act in this group.");
  expect(out).not.toContain("no Queue device may act in this group");
});

test("the queue mark on a request's ticket line says the same", () => {
  const out = fmt.request({ code: "R1", state: "open", chat: "c", tickets: [ticket], log: [] });
  expect(out).toContain(SAY);
});

test("a Ticket with no structural blocker keeps the generic sentence", () => {
  const { queue_blocker: _, ...plain } = ticket;
  expect(fmt.ticket(plain)).toContain("Queue: No Queue device may act in this group.");
});

test("a reader seat is called a reader seat, not no seat", () => {
  const command = "hmu group add ops dave --role member";
  const b = { ...blocker, role: "reader", fix: "raise_role", command };
  const out = fmt.ticket({ ...ticket, queue_blocker: b });
  expect(out).toContain(`owner dave has only a reader seat in group ops, run \`${command}\``);
  expect(out).not.toContain("has no seat");
});

test("an owner outside the project is told to be added first", () => {
  const out = fmt.ticket({
    ...ticket,
    queue_blocker: {
      ...blocker,
      owner_name: null,
      fix: "add_to_project",
      command: "hmu invite --role member",
    },
  });
  expect(out).toContain("is not a member of this project, run `hmu invite --role member`");
});
