/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The ready hint and a group that has no branch yet: the Tickets of its
// Requests are held, so builder and reviewer have no work to be told about;
// the Queue of the group's chat group has the branch to make, and only that
// Queue. Once the branch is made, builders can proceed and the Queue can sync it.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { branchBehind, branchMade } from "../src/project/request-groups-branch.ts";
import { startApprovedGroups } from "../src/project/request-groups-order.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { workDispatchOpen } from "../src/project/work-dispatch.ts";
import { workerReadyHint } from "../src/project/worker-team.ts";
import type { WorkerGrant } from "../src/project/worker-team-types.ts";
import { ALL, type Board, newBoard } from "./board-support.ts";

const grantOf = (role: WorkerGrant["role"]): WorkerGrant => ({
  role,
  agent_id: "A",
  device_id: "d1",
  label: role,
  family: "codex",
});

/** Alex holds the builder and reviewer roles; repository `web`, profile `approved`. */
function stand(): Board {
  const b = newBoard();
  write(b.db, (c) => {
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES ('web','u','main','A',1)",
    );
    c.run(
      "INSERT INTO work_profiles(name, rev, repo, checks, timeout_s, sha256, set_by, set_at) VALUES ('approved',1,'web','[]',60,'x','A',1)",
    );
    for (const role of ["builder", "reviewer"]) {
      c.run("INSERT INTO functional_roles(principal_id, role) VALUES ('A', ?1)", [role]);
    }
  });
  return b;
}

/** Request `id` in chat group `chat`, Building, with Ticket `ticket` Ready under profile `approved`. */
function ready(b: Board, chat: string, id: string, ticket: string) {
  const r = b.build(b.requestIn(chat, id.toUpperCase(), id));
  b.go(b.ticket(ticket, r.id), "ready");
  write(b.db, (c) => c.run("UPDATE work_tickets SET profile='approved' WHERE id=?1", [ticket]));
}

const hint = (b: Board, role: WorkerGrant["role"], chat = ALL) =>
  workerReadyHint(b.db, chat, "web", grantOf(role), 1000);

const group = (b: Board, requests: string[]) =>
  write(b.db, (c) => createGroupsTx(c, null, [{ requests, reason: "Together." }], "A", 50));

test("a group working without its branch: builder and reviewer idle, the Queue wakes; then it turns round", () => {
  const b = stand();
  ready(b, ALL, "r1", "T1");
  // A second Ticket of the Request with a review intent, so the reviewer has one to be held.
  b.ticket("T1b", "R1", ["T1"]); // waits in Backlog: no build intent of its own
  write(b.db, (c) =>
    c.run(
      "INSERT INTO work_dispatch(id, ticket_id, ticket_rev, purpose, state, created_at) VALUES ('T1b:r','T1b',1,'review','open',1)",
    ),
  );
  expect(hint(b, "builder")).not.toBeNull();
  expect(hint(b, "reviewer")).not.toBeNull();
  expect(hint(b, "queue")).toBeNull();

  group(b, ["r1"]);
  expect(startApprovedGroups(b.db)).toBe(1);
  expect(workDispatchOpen(b.db)).toEqual([]);
  expect(hint(b, "builder")).toBeNull();
  expect(hint(b, "reviewer")).toBeNull();
  expect(hint(b, "queue")).toBe("g1");

  expect(branchMade(b.db, "web", "g1")).toBe(true);
  expect(hint(b, "queue")).toBe("g1");
  expect(branchBehind(b.db, "web", "g1", 0, "main")).toBe(true);
  expect(hint(b, "queue")).toBe("g1");
  expect(hint(b, "builder")).toStartWith("T1:");
  expect(hint(b, "reviewer")).toBe("T1b:r");
  expect(workDispatchOpen(b.db).map((i) => i.ticket_id)).toContain("T1");
});

test("a group of another chat group does not wake this Queue", () => {
  const b = stand();
  b.group("G2");
  ready(b, "G2", "r2", "T2");
  group(b, ["r2"]);
  expect(startApprovedGroups(b.db)).toBe(1);
  expect(hint(b, "queue")).toBeNull();
  expect(hint(b, "queue", "G2")).toBe("g1");
});
