/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The round limit of a chain of asks in the store: both boards count the same
// rounds from the same events, the third round stops the conversation (no
// coordinator job, no question, no answer without work, no new ask on the
// chain), and a person of the asking board decides: accept the answer (the
// ask ends `answered`, the Ticket is released) or order the work.

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { workTicketById } from "../src/project/work.ts";
import { workAskById, workAskOrigin } from "../src/project/work-ask.ts";
import { askAnsweredTx } from "../src/project/work-ask-answer.ts";
import {
  workAskStopOfRequest,
  workAskStopOfTicket,
  workDecideAsk,
  workReceiveAskOrder,
} from "../src/project/work-ask-decide.ts";
import { workAskJobs } from "../src/project/work-ask-job.ts";
import { workReceiveAsk } from "../src/project/work-ask-receive.ts";
import { noteAnswerTx, noteQuestionTx, workAskRounds } from "../src/project/work-ask-rounds.ts";
import {
  postPlannerTx,
  workPostAsk,
  workReceiveAskMessage,
} from "../src/project/work-ask-thread.ts";
import { workShapePending } from "../src/project/work-shape.ts";
import { ask, LA, LB, pair, pump, rows, tell } from "./ask-support.ts";
import { type Board, lineIn } from "./board-support.ts";

type ChainRow = {
  rounds: number;
  pending: string | null;
  stopped_at: number | null;
  decision: string | null;
};

const chain = (b: Board): ChainRow[] =>
  rows<ChainRow>(b, "SELECT rounds, pending, stopped_at, decision FROM work_ask_chains");

const requestOf = (b: Board, ask: string): string =>
  rows<{ request_id: string }>(
    b,
    `SELECT request_id FROM work_ask_origins WHERE ask_id='${ask}'`,
  )[0]?.request_id as string;

let clock = 1000;
const step = () => {
  clock += 100;
  return clock;
};

/** B's planner answers ask `id` without work, as a Shape Run's end does it. */
function answers(b: Board, id: string, text: string) {
  const request = requestOf(b, id);
  const o = workAskOrigin(b.db, request);
  if (o === null) throw new Error("no origin");
  const now = step();
  write(b.db, (c) => {
    postPlannerTx(c, o, { id: `M-${id}`, author: "planner", author_project: "shop-b", text }, now);
    noteAnswerTx(c, LB, id, text);
    c.query("UPDATE work_requests SET state='done' WHERE id=?1").run(request);
    askAnsweredTx(c, request, text, now);
  });
}

/** The ask `id` goes over to the other board and what it sent back. */
const carry = (p: ReturnType<typeof pair>) => {
  pump(p.a, p.b, LB, step());
  pump(p.b, p.a, LA, step());
};

/** A first ask, then answers and objections until the third round: the conversation stopped (K1..K4). */
function stoppedByAnswers(last = "Answer 3.") {
  const p = pair();
  ask(p.a, p.t);
  carry(p);
  for (const n of [1, 2, 3]) {
    answers(p.b, `K${n}`, n === 3 ? last : `Answer ${n}.`);
    carry(p);
    ask(p.a, p.t, `K${n + 1}`, { previous: `K${n}`, title: "Again", text: `Objection ${n}.` });
    carry(p);
  }
  return p;
}

test("a round is a question and its answer, or an answer without work and a new ask", () => {
  const p = pair();
  ask(p.a, p.t);
  carry(p);
  expect(chain(p.a)).toEqual([]);
  answers(p.b, "K1", "Answer 1.");
  carry(p);
  // The answer is half a round on both sides.
  for (const b of [p.a, p.b]) expect(chain(b)).toMatchObject([{ rounds: 0, pending: "answer" }]);
  ask(p.a, p.t, "K2", { previous: "K1", title: "Again", text: "No." });
  carry(p);
  for (const b of [p.a, p.b]) expect(chain(b)).toMatchObject([{ rounds: 1, pending: null }]);
});

test("after three rounds both boards stop, with the same count, and nothing more is accepted", () => {
  const p = stoppedByAnswers();
  // c3: the same count on both sides, under the chain's first ask.
  for (const b of [p.a, p.b]) {
    const [c, ...more] = chain(b);
    expect(more).toEqual([]);
    expect(c?.rounds).toBe(3);
    expect(c?.stopped_at).not.toBeNull();
    expect(c?.decision).toBeNull();
  }
  // c1: no new answer without work, no new question, no coordinator job.
  expect(() =>
    tell(p.a, LA, "K4", { outcome: "answered", data: '{"text":"More."}' }, step()),
  ).toThrow("stopped");
  expect(() =>
    workReceiveAskMessage(
      p.a.db,
      LA,
      "K4",
      {
        id: "Q4",
        author: "planner",
        author_project: "shop-b",
        text: "One more question?",
        position: 1,
        question: true,
        created_at: step(),
      },
      step(),
    ),
  ).toThrow("stopped");
  expect(workAskJobs(p.a.db, LA, "K4")).toEqual([]);
  // The planner of B does not run on the stopped Request.
  expect(workShapePending(p.b.db).map((r) => r.id)).not.toContain(requestOf(p.b, "K4"));
  // A new ask on the same chain is refused on both sides, whichever ask of it it refers to.
  tell(p.a, LA, "K4", { outcome: "cancelled", data: '{"note":"x"}' }, step());
  expect(() => ask(p.a, p.t, "K5", { previous: "K1" })).toThrow("stopped");
  expect(() => ask(p.a, p.t, "K5", { previous: "K4" })).toThrow("stopped");
  expect(() =>
    workReceiveAsk(
      p.b.db,
      {
        link: LB,
        id: "K5",
        origin_project: "shop-a",
        ticket_name: "T1",
        ticket_title: "t",
        title: "Again",
        text: "x",
        asker: "alex",
        previous: "K4",
      },
      p.b.by(step()),
      lineIn("P1", "RL9", "RL9", step()),
    ),
  ).toThrow("stopped");
  expect(chain(p.a)[0]?.rounds).toBe(3);
});

test("the stopped conversation shows its positions on both sides", () => {
  const p = stoppedByAnswers();
  const mine = workAskStopOfTicket(p.a.db, p.t.id);
  expect(mine?.ask_id).toBe("K4");
  expect(mine?.chain.asking_position).toBe("Objection 3.");
  expect(mine?.chain.asked_answer).toBe("Answer 3.");
  const theirs = workAskStopOfRequest(p.b.db, requestOf(p.b, "K4"));
  expect(theirs?.chain.rounds).toBe(3);
  expect(theirs?.chain.asking_position).toBe("Objection 3.");
  expect(theirs?.chain.asked_answer).toBe("Answer 3.");
  // A Request of an earlier round, which ended, shows nothing.
  expect(workAskStopOfRequest(p.b.db, requestOf(p.b, "K1"))).toBeNull();
});

test("accepting B's answer ends the ask answered with B's words and releases the Ticket", () => {
  const p = stoppedByAnswers();
  const [now, line] = p.a.tick();
  const t = workTicketById(p.a.db, p.t.id) ?? p.t;
  expect(workTicketById(p.a.db, p.t.id)?.state).toBe("backlog");
  const ended = workDecideAsk(
    p.a.db,
    t.id,
    "accept",
    t.rev,
    p.a.by(now),
    lineIn(t.chat_id, line, t.thread_id, now),
  );
  expect([ended.outcome, ended.outcome_data]).toEqual(["answered", '{"text":"Answer 3."}']);
  expect(workTicketById(p.a.db, p.t.id)?.state).toBe("ready");
  expect(workAskStopOfTicket(p.a.db, p.t.id)).toBeNull();
  expect(chain(p.a)[0]?.decision).toBe("accept");
  // The asked board is told the ask is over; the decision is made once.
  expect(workAskById(p.a.db, LA, "K4")?.outcome).toBe("answered");
  expect(() =>
    workDecideAsk(
      p.a.db,
      t.id,
      "work",
      t.rev,
      p.a.by(step()),
      lineIn(t.chat_id, "L", t.thread_id, step()),
    ),
  ).toThrow();
});

test("accepting a long answer releases the Ticket with the whole answer", () => {
  const long = `${"Long answer. ".repeat(700)}The end.`;
  expect(long.length).toBeGreaterThan(2000);
  const p = stoppedByAnswers(long);
  const [now, line] = p.a.tick();
  const t = workTicketById(p.a.db, p.t.id) ?? p.t;
  const ended = workDecideAsk(
    p.a.db,
    t.id,
    "accept",
    t.rev,
    p.a.by(now),
    lineIn(t.chat_id, line, t.thread_id, now),
  );
  expect(ended.outcome).toBe("answered");
  expect(JSON.parse(ended.outcome_data ?? "{}").text).toBe(long);
});

/** A first ask whose planner asked questions and was answered three times. */
function stoppedByQuestions() {
  const p = pair();
  ask(p.a, p.t);
  carry(p);
  const o = workAskOrigin(p.b.db, requestOf(p.b, "K1"));
  if (o === null) throw new Error("no origin");
  for (const n of [1, 2, 3]) {
    write(p.b.db, (c) =>
      postPlannerTx(
        c,
        o,
        {
          id: `Q${n}`,
          author: "planner",
          author_project: "shop-b",
          text: `Question ${n}?`,
          question: true,
        },
        step(),
      ),
    );
    carry(p);
    workPostAsk(
      p.a.db,
      LA,
      "K1",
      { id: `R${n}`, author: "alex", author_project: "shop-a", text: `Reply ${n}.` },
      p.a.by(step()),
    );
    carry(p);
  }
  return { ...p, o };
}

test("three questions and three replies stop both sides; no fourth question or job", () => {
  const p = stoppedByQuestions();
  for (const b of [p.a, p.b]) {
    expect(chain(b)).toMatchObject([{ rounds: 3, pending: null, decision: null }]);
  }
  // Each question made a coordinator job, which the person's reply ended; no fourth.
  expect(workAskJobs(p.a.db, LA, "K1").map((j) => [j.message_id, j.status])).toEqual([
    ["Q1", "cancelled"],
    ["Q2", "cancelled"],
    ["Q3", "cancelled"],
  ]);
  expect(() =>
    workReceiveAskMessage(
      p.a.db,
      LA,
      "K1",
      {
        id: "Q4",
        author: "planner",
        author_project: "shop-b",
        text: "And again?",
        position: 7,
        question: true,
        created_at: step(),
      },
      step(),
    ),
  ).toThrow("stopped");
  expect(workAskJobs(p.a.db, LA, "K1")).toHaveLength(3);
  expect(workShapePending(p.b.db)).toEqual([]);
});

test("after questions B has a last question but no position; there is no answer to accept", () => {
  const p = stoppedByQuestions();
  for (const s of [
    workAskStopOfTicket(p.a.db, p.t.id),
    workAskStopOfRequest(p.b.db, requestOf(p.b, "K1")),
  ]) {
    expect(s?.chain.asked_question).toBe("Question 3?");
    expect(s?.chain.asked_answer).toBeNull();
    expect(s?.chain.asking_position).toBe("Reply 3.");
  }
  const [now, line] = p.a.tick();
  const t = workTicketById(p.a.db, p.t.id) ?? p.t;
  expect(() =>
    workDecideAsk(
      p.a.db,
      t.id,
      "accept",
      t.rev,
      p.a.by(now),
      lineIn(t.chat_id, line, t.thread_id, now),
    ),
  ).toThrow("no answer");
  // Nothing was recorded: the conversation is still stopped and can be ordered.
  expect(chain(p.a)[0]?.decision).toBeNull();
  expect(workTicketById(p.a.db, p.t.id)?.state).toBe("backlog");
});

test("a later question does not replace B's earlier answer", () => {
  const p = pair();
  ask(p.a, p.t);
  carry(p);
  answers(p.b, "K1", "Answer 1.");
  const o = workAskOrigin(p.b.db, requestOf(p.b, "K1"));
  if (o === null) throw new Error("no origin");
  write(p.b.db, (c) => noteQuestionTx(c, LB, "K1", "Why?"));
  const c = workAskRounds(p.b.db, LB, "K1");
  expect([c?.asked_answer, c?.asked_question]).toEqual(["Answer 1.", "Why?"]);
});

test("ordering the work lets B's planner plan, and only plan", () => {
  const p = stoppedByQuestions();
  const [now, line] = p.a.tick();
  const t = workTicketById(p.a.db, p.t.id) ?? p.t;
  const kept = workDecideAsk(
    p.a.db,
    t.id,
    "work",
    t.rev,
    p.a.by(now),
    lineIn(t.chat_id, line, t.thread_id, now),
  );
  // The ask stays open and the Ticket keeps waiting for B's work.
  expect(kept.outcome).toBeNull();
  expect(workTicketById(p.a.db, p.t.id)?.state).toBe("backlog");
  expect(chain(p.a)[0]?.decision).toBe("work");
  expect(workAskStopOfTicket(p.a.db, p.t.id)).toBeNull();
  // B hears the order (once); its planner is allowed to shape again.
  expect(workShapePending(p.b.db)).toEqual([]);
  expect(workReceiveAskOrder(p.b.db, LB, "K1", step())).toBe(true);
  expect(workReceiveAskOrder(p.b.db, LB, "K1", step())).toBe(false);
  expect(chain(p.b)[0]?.decision).toBe("work");
  expect(workShapePending(p.b.db).map((r) => r.id)).toEqual([requestOf(p.b, "K1")]);
  expect(workAskStopOfRequest(p.b.db, requestOf(p.b, "K1"))).toBeNull();
  // After the order the limit still holds: no question and no answer without work.
  expect(() =>
    workReceiveAskMessage(
      p.a.db,
      LA,
      "K1",
      {
        id: "Q5",
        author: "planner",
        author_project: "shop-b",
        text: "Again?",
        position: 8,
        question: true,
        created_at: step(),
      },
      step(),
    ),
  ).toThrow("stopped");
});
