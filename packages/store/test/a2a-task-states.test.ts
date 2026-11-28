/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How an A2A task moves in the store (hitmeup-store
// tests/a2a_task_states.rs): only the addressed agent answers, in the task's
// DM, while the task is open; exactly one final wins; a request is handed
// once the agent may have seen it, and only a task with nothing handed is
// canceled. The two thread races are both orders in turn: whichever commits
// first wins.

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createA2aPeer } from "../src/project/a2a.ts";
import {
  A2A_SELECTORS,
  a2aTaskOfMessage,
  cancelA2aTask,
  handA2a,
} from "../src/project/a2a-task-states.ts";
import { a2aContextRoot, a2aTask, a2aTaskMessages } from "../src/project/a2a-tasks.ts";
import { createAgent } from "../src/project/agents.ts";
import { delivery, markDelivery } from "../src/project/deliveries.ts";
import { dmThread, message } from "../src/project/message-reads.ts";
import { human, lost, post, sendAs, setup } from "./a2a-support.ts";

function fx() {
  const f = setup();
  createAgent(
    f.db,
    { ...human("AG2", "member"), kind: "agent", account_id: null },
    "acc-BOB",
    "BOB",
    2,
  );
  return { ...f, dm: dmThread(f.db, [f.peer, "AG"], 100) };
}
type Fx = ReturnType<typeof fx>;

/** A new task `task` with request message `id`. */
function request(f: Fx, id: string, task: string): void {
  const p = {
    ...post([f.peer, 7], task, true, `ctx-${task}`, true, `a-${id}`),
    digest: new TextEncoder().encode(id),
  };
  sendAs(
    f.db,
    [id, id, f.dm, f.peer],
    { kind: "a2a", post: p },
    [{ principal_id: "AG", attention: "wake", reason: "dm" }],
    {
      selectors: A2A_SELECTORS,
    },
  );
}

/** The agent's answer `id` to `task` (`final`: its final state) in thread `thread`. */
function answerIn(
  f: Fx,
  [id, sender, chat]: readonly [string, string, string],
  thread: string,
  task: string,
  final: string | null,
): void {
  sendAs(
    f.db,
    [id, thread, chat, sender],
    { kind: "a2a_reply", reply: { task_id: task, final_state: final } },
    [],
  );
}

/** answerIn, in the task's thread. */
const answer = (
  f: Fx,
  who: readonly [string, string, string],
  task: string,
  final: string | null,
) => answerIn(f, who, a2aContextRoot(f.db, f.peer, "AG", `ctx-${task}`) ?? who[0], task, final);

function handed(f: Fx, request: string): boolean {
  const c = new Database(f.path, { readonly: true });
  const r = c
    .query<{ h: number }, [string]>(
      "SELECT handed_at IS NOT NULL AS h FROM deliveries WHERE message_id=?1 AND recipient_id='AG'",
    )
    .get(request);
  c.close();
  return r?.h === 1;
}

const state = (f: Fx, task: string) => a2aTask(f.db, f.peer, "AG", task)?.state;
const notCancelable = (c: object) => "not_cancelable" in c;

describe("A2A task states", () => {
  test("only the agent answers, in the DM, and one final wins", () => {
    const f = fx();
    request(f, "R1", "T1");
    // Not the addressed agent; not in the task's DM; not a final state.
    const dm2 = dmThread(f.db, ["BOB", "AG2"], 100);
    expect(lost(() => answer(f, ["X1", "AG2", f.dm], "T1", null))).toBe(true);
    expect(lost(() => answer(f, ["X2", "AG", dm2], "T1", null))).toBe(true);
    expect(lost(() => answer(f, ["X3", "AG", f.dm], "T1", "canceled"))).toBe(true);
    expect(lost(() => answer(f, ["X4", "AG", f.dm], "NOPE", null))).toBe(true);
    // Progress: working; then the final.
    answer(f, ["P1", "AG", f.dm], "T1", null);
    expect(state(f, "T1")).toBe("working");
    answer(f, ["F1", "AG", f.dm], "T1", "completed");
    const t = a2aTask(f.db, f.peer, "AG", "T1");
    expect([t?.state, t?.final_message_id]).toEqual(["completed", "F1"]);
    expect(a2aTaskMessages(f.db, "T1").map((m) => m.message_id)).toEqual(["R1", "P1", "F1"]);
    // A second final, or any answer after it: refused; nothing written.
    expect(lost(() => answer(f, ["F2", "AG", f.dm], "T1", "failed"))).toBe(true);
    expect(lost(() => answer(f, ["P2", "AG", f.dm], "T1", null))).toBe(true);
    for (const id of ["X1", "X2", "X3", "X4", "F2", "P2"]) expect(message(f.db, id)).toBeNull();
    // A failed task.
    request(f, "R2", "T2");
    answer(f, ["F3", "AG", f.dm], "T2", "failed");
    expect(state(f, "T2")).toBe("failed");
    // The task of a message, a request or an answer.
    expect(a2aTaskOfMessage(f.db, "F1")?.id).toBe("T1");
    expect(a2aTaskOfMessage(f.db, "NOPE")).toBeNull();
  });

  test("a task is canceled only while nothing was handed", () => {
    const f = fx();
    // Unhanded: canceled, the request retired, never shown after.
    request(f, "R1", "T1");
    expect(cancelA2aTask(f.db, f.peer, "AG", "T1", 200)).toEqual({ canceled: true });
    expect(delivery(f.db, "R1", "AG")?.retired).toBe("task_canceled");
    expect(handA2a(f.db, "R1", 201)).toBe(false);
    expect(cancelA2aTask(f.db, f.peer, "AG", "T1", 202)).toEqual({ canceled: true });
    expect(lost(() => answer(f, ["F1", "AG", f.dm], "T1", "completed"))).toBe(true);
    // Handed: not cancelable.
    request(f, "R2", "T2");
    expect(handA2a(f.db, "R2", 210)).toBe(true);
    expect(handA2a(f.db, "R2", 211)).toBe(true);
    expect(notCancelable(cancelA2aTask(f.db, f.peer, "AG", "T2", 212))).toBe(true);
    expect(state(f, "T2")).toBe("submitted");
    // Finished: not cancelable. Another peer's, or unknown: not found.
    request(f, "R3", "T3");
    answer(f, ["F3", "AG", f.dm], "T3", "completed");
    expect(notCancelable(cancelA2aTask(f.db, f.peer, "AG", "T3", 220))).toBe(true);
    const other = createA2aPeer(f.db, "gamma", "ALEX", new Uint8Array(32).fill(9), null, 10);
    request(f, "R4", "T4");
    for (const [p, a, t] of [
      [other, "AG", "T4"],
      [f.peer, "AG2", "T4"],
      [f.peer, "AG", "NOPE"],
    ] as const) {
      expect(cancelA2aTask(f.db, p, a, t, 230)).toEqual({ not_found: true });
    }
    // A message that is no request is always shown.
    expect(handA2a(f.db, "F3", 240)).toBe(true);
  });

  test("the hand and the cancel: whichever commits first wins", () => {
    const f = fx();
    request(f, "R1", "T1");
    expect(handA2a(f.db, "R1", 300)).toBe(true);
    expect(notCancelable(cancelA2aTask(f.db, f.peer, "AG", "T1", 300))).toBe(true);
    request(f, "R2", "T2");
    expect(cancelA2aTask(f.db, f.peer, "AG", "T2", 300)).toEqual({ canceled: true });
    expect(handA2a(f.db, "R2", 300)).toBe(false);
  });

  test("a final and a cancel: whichever commits first wins", () => {
    const f = fx();
    request(f, "R1", "T1");
    answer(f, ["F1", "AG", f.dm], "T1", "completed");
    expect(notCancelable(cancelA2aTask(f.db, f.peer, "AG", "T1", 300))).toBe(true);
    expect(state(f, "T1")).toBe("completed");
    request(f, "R2", "T2");
    expect(cancelA2aTask(f.db, f.peer, "AG", "T2", 300)).toEqual({ canceled: true });
    expect(lost(() => answer(f, ["F2", "AG", f.dm], "T2", "completed"))).toBe(true);
    expect(state(f, "T2")).toBe("canceled");
  });

  test("an answer or a mark hands the request, and stays in the task's thread", () => {
    const f = fx();
    // Progress without any read or listing before: handed, working, and no
    // longer cancelable.
    request(f, "R1", "T1");
    expect(handed(f, "R1")).toBe(false);
    answer(f, ["P1", "AG", f.dm], "T1", null);
    expect(handed(f, "R1")).toBe(true);
    expect(notCancelable(cancelA2aTask(f.db, f.peer, "AG", "T1", 300))).toBe(true);
    // A read mark hands it too.
    request(f, "R2", "T2");
    markDelivery(f.db, "R2", "AG", "read", null, 301);
    expect(handed(f, "R2")).toBe(true);
    expect(notCancelable(cancelA2aTask(f.db, f.peer, "AG", "T2", 302))).toBe(true);
    // An answer outside the task's thread: refused, nothing written; in
    // another context's thread too.
    request(f, "R3", "T3");
    expect(lost(() => answerIn(f, ["X1", "AG", f.dm], "X1", "T3", null))).toBe(true);
    expect(lost(() => answerIn(f, ["X2", "AG", f.dm], "R1", "T3", "completed"))).toBe(true);
    expect([message(f.db, "X1"), message(f.db, "X2")]).toEqual([null, null]);
    expect(state(f, "T3")).toBe("submitted");
    answer(f, ["F3", "AG", f.dm], "T3", "completed");
    expect(message(f.db, "F3")?.thread_id).toBe("R3");
  });
});
