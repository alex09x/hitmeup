/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The ready hint of a paused project: no role that takes new project work is
// told about any, and the hint comes back on resume. The chat-host role
// answers messages, so the pause does not touch it.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { setProjectPause } from "../src/project/pause.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { workerReadyHint } from "../src/project/worker-team.ts";
import type { WorkerGrant } from "../src/project/worker-team-types.ts";
import { ALL, type Board, newBoard } from "./board-support.ts";
import { person } from "./replica-support.ts";

const grantOf = (role: WorkerGrant["role"]): WorkerGrant => ({
  role,
  agent_id: "A",
  device_id: "d1",
  label: role,
  family: "codex",
});

function stand(): Board {
  const b = newBoard();
  insertPrincipal(b.db, { ...person("ADM"), role: "admin" });
  write(b.db, (c) => {
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES ('web','u','main','A',1)",
    );
    c.run(
      "INSERT INTO work_profiles(name, rev, repo, checks, timeout_s, sha256, set_by, set_at) VALUES ('approved',1,'web','[]',60,'x','A',1)",
    );
    for (const role of ["coordinator", "builder", "reviewer"]) {
      c.run("INSERT INTO functional_roles(principal_id, role) VALUES ('A', ?1)", [role]);
    }
  });
  return b;
}

const hint = (b: Board, role: WorkerGrant["role"]) =>
  workerReadyHint(b.db, ALL, "web", grantOf(role), 1000);

test("a Request in the Inbox: the shape hint is null while paused, set again after resume", () => {
  const b = stand();
  b.requestIn(ALL, "R1", "r1");
  expect(hint(b, "coordinator")).toBe("R1");
  setProjectPause(b.db, "ADM", true);
  expect(hint(b, "coordinator")).toBeNull();
  setProjectPause(b.db, "ADM", false);
  expect(hint(b, "coordinator")).toBe("R1");
});

test("an open intent: the builder hint is null while paused, set again after resume", () => {
  const b = stand();
  const r = b.build(b.requestIn(ALL, "R1", "r1"));
  b.go(b.ticket("T1", r.id), "ready");
  write(b.db, (c) => c.run("UPDATE work_tickets SET profile='approved' WHERE id='T1'"));
  expect(hint(b, "builder")).toStartWith("T1:");
  setProjectPause(b.db, "ADM", true);
  expect(hint(b, "builder")).toBeNull();
  expect(hint(b, "reviewer")).toBeNull();
  expect(hint(b, "queue")).toBeNull();
  setProjectPause(b.db, "ADM", false);
  expect(hint(b, "builder")).toStartWith("T1:");
});

test("the chat-host hint does not change with the pause", () => {
  const b = stand();
  setProjectPause(b.db, "ADM", true);
  expect(hint(b, "chat-host")).toBeNull();
  setProjectPause(b.db, "ADM", false);
  expect(hint(b, "chat-host")).toBeNull();
});
