/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A2A tasks in the store (hitmeup-store tests/a2a_tasks.rs): a peer's
// request is a message of its DM with the agent, sent through the ordinary
// send with the task and context recorded in the same transaction; inside
// it, the exposure, the chat, the context and the (open) task must all be
// this peer's with this agent, or nothing is written.

import { describe, expect, test } from "bun:test";
import { exposeToA2a, unexposeFromA2a } from "../src/project/a2a.ts";
import { a2aContextRoot, a2aTask, a2aTaskMessages } from "../src/project/a2a-tasks.ts";
import { dmThread, message } from "../src/project/message-reads.ts";
import { lost, post, request, setup } from "./a2a-support.ts";

describe("A2A tasks", () => {
  test("a request records its task and context with the message", () => {
    const { db, peer, other } = setup();
    const dm = dmThread(db, [peer, "AG"], 100);
    request(db, ["M1", "M1", dm, peer], post([peer, 7], "T1", true, "C1", true, "a-1"));
    expect(a2aContextRoot(db, peer, "AG", "C1")).toBe("M1");
    const t = a2aTask(db, peer, "AG", "T1");
    expect([t?.state, t?.request_message_id, t?.context_id]).toEqual(["submitted", "M1", "C1"]);
    // A follow-up in the same task and context; a new task in the same context.
    request(db, ["M2", "M1", dm, peer], post([peer, 7], "T1", false, "C1", false, "a-2"));
    request(db, ["M3", "M1", dm, peer], post([peer, 7], "T2", true, "C1", false, "a-3"));
    expect(a2aTaskMessages(db, "T1")).toEqual([
      { message_id: "M1", a2a_message_id: "a-1" },
      { message_id: "M2", a2a_message_id: "a-2" },
    ]);
    expect(a2aTaskMessages(db, "T2")).toHaveLength(1);
    // Another peer's task is not visible to this one, nor its context.
    expect(a2aTask(db, other, "AG", "T1")).toBeNull();
    expect(a2aContextRoot(db, other, "AG", "C1")).toBeNull();
    // The same context id of another peer is its own.
    const dm2 = dmThread(db, [other, "AG"], 100);
    request(db, ["M4", "M4", dm2, other], post([other, 8], "T3", true, "C1", true, "a-1"));
    expect([a2aContextRoot(db, other, "AG", "C1"), a2aContextRoot(db, peer, "AG", "C1")]).toEqual([
      "M4",
      "M1",
    ]);
  });

  test("what allows a request is checked inside the send", () => {
    const { db, peer, other, sql } = setup();
    const dm = dmThread(db, [peer, "AG"], 100);
    request(db, ["M1", "M1", dm, peer], post([peer, 7], "T1", true, "C1", true, "a-1"));
    // Not the peer's DM with the agent; not the peer as sender.
    const otherDm = dmThread(db, [other, "AG"], 100);
    const bobDm = dmThread(db, ["BOB", "AG"], 100);
    const fresh = (key: string) => post([peer, 7], "TX", true, "CX", true, key);
    expect(lost(() => request(db, ["X1", "X1", otherDm, peer], fresh("x-1")))).toBe(true);
    expect(lost(() => request(db, ["X2", "X2", bobDm, peer], fresh("x-2")))).toBe(true);
    expect(lost(() => request(db, ["X3", "X3", dm, "BOB"], fresh("x-3")))).toBe(true);
    // Another peer's context or task.
    expect(
      lost(() =>
        request(db, ["X4", "M1", otherDm, other], post([other, 8], "TX", true, "C1", false, "x-4")),
      ),
    ).toBe(true);
    expect(
      lost(() =>
        request(db, ["X5", "M1", otherDm, other], post([other, 8], "T1", false, "C1", true, "x-5")),
      ),
    ).toBe(true);
    // A context started meanwhile by a parallel request: not a second root.
    expect(
      lost(() =>
        request(db, ["X0", "X0", dm, peer], post([peer, 7], "TX", true, "C1", true, "x-0")),
      ),
    ).toBe(true);
    // A task in another context.
    request(db, ["M2", "M2", dm, peer], post([peer, 7], "T2", true, "C2", true, "a-2"));
    expect(
      lost(() =>
        request(db, ["X6", "M1", dm, peer], post([peer, 7], "T2", false, "C1", false, "x-6")),
      ),
    ).toBe(true);
    // A finished task takes no more.
    sql("UPDATE a2a_tasks SET state='completed' WHERE id='T1'");
    expect(
      lost(() =>
        request(db, ["X7", "M1", dm, peer], post([peer, 7], "T1", false, "C1", false, "x-7")),
      ),
    ).toBe(true);
    // Unexposed; then the agent paused.
    unexposeFromA2a(db, "AG", peer, "BOB", 20);
    expect(lost(() => request(db, ["X8", "X8", dm, peer], fresh("x-8")))).toBe(true);
    exposeToA2a(db, "AG", peer, "BOB", 21);
    request(db, ["M3", "M3", dm, peer], post([peer, 7], "T3", true, "C3", true, "a-3"));
    sql("UPDATE principals SET paused_at=22 WHERE id='AG'");
    expect(lost(() => request(db, ["X9", "X9", dm, peer], fresh("x-9")))).toBe(true);
    // Nothing of a refused request was written.
    for (const id of ["X0", "X1", "X2", "X3", "X4", "X5", "X6", "X7", "X8", "X9"])
      expect(message(db, id)).toBeNull();
    expect(a2aTask(db, peer, "AG", "TX")).toBeNull();
    expect(a2aContextRoot(db, peer, "AG", "CX")).toBeNull();
  });

  test("an exposure by a former owner allows nothing", () => {
    const { db, peer, sql } = setup();
    const dm = dmThread(db, [peer, "AG"], 100);
    // The agent changes hands: BOB's exposure no longer holds.
    sql("UPDATE ownership SET until=30 WHERE agent_id='AG' AND until IS NULL");
    expect(
      lost(() =>
        request(db, ["X1", "X1", dm, peer], post([peer, 7], "TX", true, "CX", true, "x-1")),
      ),
    ).toBe(true);
  });
});
