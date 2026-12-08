/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// 'For you' items of a conversation between projects that stopped at the round
// limit (xtalk, no Rust reference): the same item on both sides, with the
// thread, what each side proposes and what is to decide. The asking project's
// people decide (`ticket decide`); the asked project's people read it, and the
// planner there waits for the decision.

import { ask as proto, work as wproto } from "@hitmeup/proto";
import type { Request, Ticket } from "@hitmeup/store/src/project/work.ts";
import { workAskOrigin } from "@hitmeup/store/src/project/work-ask.ts";
import {
  type Stop,
  workAskStopOfRequest,
  workAskStopOfTicket,
} from "@hitmeup/store/src/project/work-ask-decide.ts";
import type { InProject } from "../projects.ts";
import { peerName, threadOf } from "../work/ask-view.ts";
import { type Waits, waits } from "./work-board-parts.ts";

type Json = Record<string, unknown>;

const said = (n: number) => `${n} round${n === 1 ? "" : "s"}`;

/** What the stopped conversation `s` shows on both sides: the thread, both positions, the decision. */
function detail(ip: InProject, s: Stop, asking: string, asked: string, decides: boolean): Json {
  return {
    rounds: s.chain.rounds,
    rounds_max: proto.ROUNDS_MAX,
    side: decides ? "asking" : "asked",
    ask: s.ask_id,
    asking_project: asking,
    asked_project: asked,
    thread: threadOf(ip.db, s.link_id, s.ask_id),
    positions: {
      // B's position is its answer without work; its last question is shown apart.
      asked: {
        project: asked,
        text: s.chain.asked_answer ?? "",
        question: s.chain.asked_question ?? "",
      },
      asking: { project: asking, text: s.chain.asking_position ?? "" },
    },
    // What the asking project's people decide between: there is nothing to accept before B answered.
    decide: decides ? (s.chain.asked_answer === null ? ["work"] : ["accept", "work"]) : [],
  };
}

/** What Ticket `t` of the asking project waits for when its conversation stopped at the round limit; null when it did not. */
export function stopOfTicket(ip: InProject, hmu: string, t: Ticket): Waits | null {
  const s = workAskStopOfTicket(ip.db, t.id);
  if (s === null) return null;
  const n = wproto.ticketName(t.code, t.n);
  const peer = peerName(ip.db, s.link_id);
  const why =
    `The conversation with ${peer} stopped after ${said(s.chain.rounds)} with no plan and no agreement. ` +
    (s.chain.asked_answer === null
      ? "It gave no answer to accept: order it to do the work."
      : "Accept its answer, or order it to do the work.");
  const run = [
    `ticket thread list ${n}`,
    ...(s.chain.asked_answer === null ? [] : [`ticket decide ${n} accept --if-rev ${t.rev}`]),
    `ticket decide ${n} work --if-rev ${t.rev}`,
  ];
  const w = waits(hmu, ["ticket", n, t.title], s.chain.stopped_at ?? t.updated_at, why, run);
  w.item.stop = detail(ip, s, ip.project.name, peer, true);
  return w;
}

/** What Request `r` that came in by an ask waits for when its conversation stopped at the round limit; null when it did not. */
export function stopOfRequest(ip: InProject, hmu: string, r: Request): Waits | null {
  const s = workAskStopOfRequest(ip.db, r.id);
  const o = s === null ? null : workAskOrigin(ip.db, r.id);
  if (s === null || o === null) return null;
  const why =
    `The conversation with ${o.origin_project} stopped after ${said(s.chain.rounds)} with no plan and no agreement. ` +
    `${o.origin_project} decides: it accepts your answer or orders the work. The planner waits for it.`;
  const w = waits(hmu, ["request", r.code, r.title], s.chain.stopped_at ?? r.updated_at, why, [
    `request thread list ${r.code}`,
  ]);
  w.item.stop = detail(ip, s, o.origin_project, ip.project.name, false);
  return w;
}
