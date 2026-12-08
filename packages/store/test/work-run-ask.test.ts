/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Run that ends with an ask: the store's rule (xtalk).

import { expect, test } from "bun:test";
import { write } from "../src/conn.ts";
import { ticketTx, workTicketById } from "../src/project/work.ts";
import { workAskById, workOpenAsk } from "../src/project/work-ask.ts";
import { endRunAskTx } from "../src/project/work-run-ask.ts";
import { runTx } from "../src/project/work-runs.ts";
import { immediate } from "../src/tx.ts";
import { LA, pair, rows } from "./ask-support.ts";
import { type Board, lineIn } from "./board-support.ts";

const said = {
  answers: [],
  key: "E1",
  digest: new Uint8Array(32),
  session_id: "S1",
  report: "Needs the other project first.",
  route: null,
};

/** A Ticket that Runs, with a claimed Run `RUN1` on it. */
function running() {
  const { a, b, t } = pair();
  const go = a.go(t, "running");
  write(a.db, (c) =>
    c.run(
      `INSERT INTO work_runs(id,ticket_id,purpose,fence,agent_id,session_id,device_id,mode,ticket_rev,
         criteria_rev,repo,repo_url,base,profile,profile_rev,state,lease_until,claim_key,created_at)
       VALUES ('RUN1','${go.id}','build',1,'A','S1','D1','isolated',${go.rev},1,'web','/r','main','web',1,
         'claimed',999999,'k1',1)`,
    ),
  );
  return { a, b, t: go };
}

/** Run `RUN1` of `a` ends asking `project`; null when it was made, else why not. */
function endAsk(a: Board, project: string, over: { title?: string; text?: string } = {}) {
  const [now, line] = a.tick();
  return write(a.db, (c) =>
    immediate(c, (tx) => {
      const run = runTx(tx, "RUN1");
      const t = run === null ? null : ticketTx(tx, run.ticket_id);
      if (run === null || t === null) throw new Error("no run");
      const end = {
        kind: "ask" as const,
        project,
        title: over.title ?? "Need an API",
        text: over.text ?? "Add /v1/x please.",
      };
      return endRunAskTx(
        a.db,
        tx,
        t,
        run,
        end,
        said,
        a.by(now),
        lineIn(t.chat_id, line, t.thread_id, now),
      );
    }),
  );
}

const counts = (a: Board, id: string) =>
  rows<{ failed_runs: number; fix_round: number }>(
    a,
    `SELECT failed_runs, fix_round FROM work_tickets WHERE id='${id}'`,
  )[0] ?? { failed_runs: -1, fix_round: -1 };

test("the end sends the ask, holds the Ticket, and counts no failure and no fix round", () => {
  const { a, t } = running();
  const before = counts(a, t.id);
  expect(endAsk(a, LA)).toBeNull();
  // The ask is the Run's: made once, sent to the linked project, open on the Ticket.
  const ask = workOpenAsk(a.db, t.id);
  expect([ask?.id, ask?.link_id, ask?.title]).toEqual(["RUN1", LA, "Need an API"]);
  expect(rows(a, "SELECT 1 FROM work_ask_outbox")).toHaveLength(1);
  // The Ticket waits in Backlog with nothing to claim; the Run is done, not failed.
  expect(workTicketById(a.db, t.id)?.state).toBe("backlog");
  expect(workTicketById(a.db, t.id)?.holder).toBeNull();
  expect(rows(a, "SELECT 1 FROM work_dispatch WHERE state IN ('open','claimed')")).toHaveLength(0);
  const run = rows<{ state: string; why: string | null; end_key: string; outcome: string }>(
    a,
    "SELECT state, why, end_key, outcome FROM work_runs WHERE id='RUN1'",
  )[0];
  expect([run?.state, run?.why, run?.end_key]).toEqual(["done", null, "E1"]);
  expect(JSON.parse(run?.outcome ?? "{}")).toEqual({ ticket_state: "backlog", waits: null });
  expect(counts(a, t.id)).toEqual(before);
});

test("an ask to a project with no link is refused and names the project", () => {
  const { a, t } = running();
  const why = endAsk(a, "nowhere");
  expect(why).toContain('"nowhere"');
  expect(why).toContain("no link");
  // Nothing was written: the Run still holds the Ticket, which still runs.
  expect(workTicketById(a.db, t.id)?.state).toBe("running");
  expect(rows(a, "SELECT state FROM work_runs WHERE id='RUN1'")).toEqual([{ state: "claimed" }]);
  expect(rows(a, "SELECT 1 FROM work_asks")).toHaveLength(0);
});

test("it has the limits and the idempotency of a person's ask", () => {
  const { a, t } = running();
  // Words are needed, as for a person.
  expect(endAsk(a, LA, { text: " " })).toContain("needs a title and words");
  expect(workTicketById(a.db, t.id)?.state).toBe("running");
  // The same ask again (the same Run): the same ask, not a second one.
  expect(endAsk(a, LA)).toBeNull();
  expect(endAsk(a, LA)).toBeNull();
  expect(rows(a, "SELECT 1 FROM work_asks")).toHaveLength(1);
  expect(workAskById(a.db, LA, "RUN1")?.ticket_id).toBe(t.id);
});
