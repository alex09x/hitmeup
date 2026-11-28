/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An agent's answer to an A2A task (hitmeup-server a2a/answer.rs): an
// ordinary send into the task's DM with `request: {id, final, state}`, where
// `id` is the request message the agent answers. Without `final` it is
// progress (the task is `working`); with it the task finishes (`completed`,
// or `failed`). Only the agent the task was sent to answers, only while the
// task is open; that is checked again inside the send's transaction.

import { ApiError } from "@hitmeup/proto";
import { StoreError } from "@hitmeup/store";
import { a2aTaskOfMessage } from "@hitmeup/store/src/project/a2a-task-states.ts";
import { terminal } from "@hitmeup/store/src/project/a2a-tasks.ts";
import type { Authority } from "@hitmeup/store/src/project/fed-authority.ts";
import { invalid } from "../errors.ts";
import type { InProject } from "../projects.ts";
import type { TaskAnswer } from "../routes/send-req.ts";

/** Files to a remote A2A agent travel inline: at most this many bytes in all. */
export const INLINE_MAX = 10 * 1024 * 1024;

/** The final state an answer asks for (null for progress). */
function finalState(a: TaskAnswer): string | null {
  if (!a.final) {
    if (a.state !== null) throw invalid("`request.state` goes with `final: true`.");
    return null;
  }
  if (a.state === null || a.state === "completed") return "completed";
  if (a.state === "failed") return "failed";
  throw invalid("`request.state` is completed or failed.");
}

/** What allows `ip.me`'s answer `a`. */
export function authority(ip: InProject, a: TaskAnswer): Authority {
  const state = finalState(a);
  const notFound = () => ApiError.addressNotFound(`A2A request ${a.id}`);
  const task = a2aTaskOfMessage(ip.db, a.id.toUpperCase());
  // Another's task is nobody's business: the same answer as none.
  if (task === null || task.agent_id !== ip.me.id) throw notFound();
  if (terminal(task.state))
    throw new StoreError({ kind: "authority_lost", message: `the task is ${task.state}` });
  return { kind: "a2a_reply", reply: { task_id: task.id, final_state: state } };
}
