/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The coordinator's ready hint and ask jobs (ask-jobs/claim): a question of
// the peer's planner is work while it is ready, or running with its lease
// ended, and none while a claim holds it or once its ask has ended.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { setProjectPause } from "../src/project/pause.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { workAskJobClaim } from "../src/project/work-ask-job.ts";
import { workReceiveAskMessage } from "../src/project/work-ask-thread.ts";
import { workerReadyHint } from "../src/project/worker-team.ts";
import { ask, LA, pair } from "./ask-support.ts";
import { ALL, type Board } from "./board-support.ts";
import { person } from "./replica-support.ts";

const hint = (b: Board, now = 1000) =>
  workerReadyHint(
    b.db,
    ALL,
    "web",
    { role: "coordinator", agent_id: "A", device_id: "d1", label: "c", family: "claude" },
    now,
  );

/** Board A whose Ticket T1 asks over LA, and the peer's planner asked question Q1 in the thread. */
function asked(): Board {
  const { a, t } = pair();
  write(a.db, (c) =>
    c.run("INSERT INTO functional_roles(principal_id, role) VALUES ('A','coordinator')"),
  );
  ask(a, t);
  workReceiveAskMessage(
    a.db,
    LA,
    "K1",
    {
      id: "Q1",
      author: "planner",
      author_project: "shop-b",
      text: "Which version of the API?",
      position: 1,
      question: true,
      created_at: 5,
    },
    5,
  );
  return a;
}

const job = (b: Board, status: string, until: number) =>
  write(b.db, (c) =>
    c.run("UPDATE work_ask_jobs SET status=?1, lease_until=?2 WHERE message_id='Q1'", [
      status,
      until,
    ]),
  );

test("a ready ask job is the coordinator's work, with no Request to shape", () => {
  const a = asked();
  expect(hint(a)).toBe("Q1");
  const got = workAskJobClaim(a.db, "A", 1000);
  expect(got?.job.message_id).toBe("Q1");
  // The claim holds the job: no work while its lease runs.
  expect(hint(a)).toBeNull();
});

test("a running job whose lease ended is work again; one whose lease is live is not", () => {
  const a = asked();
  job(a, "running", 5000);
  expect(hint(a)).toBeNull();
  job(a, "running", 500);
  expect(hint(a)).toBe("Q1");
});

test("a job whose ask ended is no work", () => {
  const a = asked();
  write(a.db, (c) => c.run("UPDATE work_asks SET outcome='withdrawn' WHERE id='K1'"));
  expect(hint(a)).toBeNull();
  job(a, "running", 500);
  expect(hint(a)).toBeNull();
});

test("a paused project gives no hint for an ask job", () => {
  const a = asked();
  insertPrincipal(a.db, { ...person("ADM"), role: "admin" });
  setProjectPause(a.db, "ADM", true);
  expect(hint(a)).toBeNull();
  setProjectPause(a.db, "ADM", false);
  expect(hint(a)).toBe("Q1");
});
