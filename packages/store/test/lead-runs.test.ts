/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Lead Runs: the migration that stores them, the opening of a round, the
// claim, renewal and expiry, the round limit (a failed or expired Run counts)
// and a person's answer to the lead's question.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { isKind } from "../src/error.ts";
import { closeProject, openProject } from "../src/project/index.ts";
import { workLeadAnswer, workLeadOf } from "../src/project/lead-answer.ts";
import {
  workLeadClaim,
  workLeadExpire,
  workLeadOverdue,
  workLeadPending,
  workLeadRenew,
} from "../src/project/lead-runs.ts";
import { PROJECT } from "../src/schema/index.ts";
import { type LeadWorld, leadWorld } from "./lead-support.ts";
import { projectBelow } from "./migrate-support.ts";

const ASK = {
  kind: "ask",
  reason: "Two readings of c1 fit the code.",
  question: "Which page counts as the index?",
  options: ["index.html at the root", "public/index.html"],
  recommended: 2,
};

/** The lease of the claimed lead Run ends, and the Run is expired. */
function lapse(l: LeadWorld): void {
  l.sql((c) => c.run("UPDATE work_lead_runs SET lease_until=1 WHERE state='claimed'"));
  const [overdue] = workLeadOverdue(l.db, Number.MAX_SAFE_INTEGER);
  if (overdue === undefined) throw new Error("no overdue lead Run");
  expect(workLeadExpire(l.db, overdue.id)).toBe(true);
}

/** The open lead Run of T1, claimed by the lead. */
function claimOpen(l: LeadWorld) {
  const [run] = workLeadPending(l.db);
  if (run === undefined) throw new Error("no open lead Run");
  return l.claim(run);
}

/** Answer the open question of T1 with `option` and `text`, as bob. */
function answer(l: LeadWorld, option: number, text: string | null = null) {
  const t = l.ticket();
  return workLeadAnswer(
    l.db,
    "T1",
    t.rev,
    { option, text },
    { actor: "B", role: null, now: 0 },
    l.lines(),
  );
}

test("c1: a project of v114 migrates: its Tickets keep their rows, with no lead rounds, and lead Runs can be stored", () => {
  const path = projectBelow(115, (c) => {
    c.run(`
      INSERT INTO principals(id,name,kind,account_id,role,created_at)
        VALUES('A','alex','human','ACCOUNT','owner',1);
      INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
        VALUES('R1','site','Landing','building','P','M1','A',1,1);
      INSERT INTO work_tickets(id,request_id,n,title,state,waits,note,thread_id,created_by,created_at,updated_at)
        VALUES('T1','R1',1,'Write the page','review','person','Look.','M2','A',1,1);`);
  });
  const before = new Database(path);
  const version = before.query("SELECT value FROM meta WHERE key='schema_version'").get();
  const kept = before.query("SELECT * FROM work_tickets").all();
  before.close();
  expect(version).toEqual({ value: "114" });
  closeProject(openProject(path));
  const raw = new Database(path);
  try {
    const v = raw.query("SELECT value FROM meta WHERE key='schema_version'").get() as {
      value: string;
    };
    expect(Number(v.value)).toBe(PROJECT[PROJECT.length - 1]?.[0] ?? 0);
    expect(raw.query("SELECT * FROM work_tickets").all()).toEqual(
      kept.map((row) => {
        const r = row as Record<string, unknown>;
        return {
          ...r,
          lead_rounds: 0,
          review_returns: r.fix_round,
          group_reopens: 0,
          review_rounds: 0,
          review_cap_fix: 0,
        };
      }),
    );
    const ins = (id: string, state: string) =>
      raw.run(
        `INSERT INTO work_lead_runs(id,ticket_id,ticket_rev,round,cause,state,created_at)
           VALUES ('${id}','T1',1,1,'cannot_check','${state}',5)`,
      );
    ins("L1", "open");
    // One live lead Run per Ticket; the states are a closed list.
    expect(() => ins("L2", "claimed")).toThrow();
    expect(() => ins("L3", "waiting")).toThrow();
    raw.run(`UPDATE work_lead_runs SET state='done', decision='{"kind":"ask"}' WHERE id='L1'`);
    expect(() => raw.run("UPDATE work_lead_runs SET decision='not json' WHERE id='L1'")).toThrow();
  } finally {
    raw.close();
  }
});

test("opening a round: the Ticket waits for the lead, its intent ends, and the open Run is pending", () => {
  const l = leadWorld();
  const run = l.open("cannot_check");
  expect(run).toMatchObject({ round: 1, state: "open", cause: "cannot_check", fence: 0 });
  const t = l.ticket();
  expect([t.state, t.waits]).toEqual(["review", "lead"]);
  expect(t.note).toBe("Waits for the lead (round 1 of 2): a review could not check the criteria.");
  expect(workLeadPending(l.db).map((r) => r.id)).toEqual([run?.id ?? ""]);
  expect(l.log("lead_round")).toHaveLength(1);
});

test("only an agent of the coordinator role claims; the claim keeps the fence and candidate, renews and replays", () => {
  const l = leadWorld();
  const run = l.open();
  if (run === null) throw new Error("no run");
  const builder = { actor: l.builder.agent, role: null, now: 0 };
  const ask = { key: "k0", digest: new Uint8Array([1]), session: l.builder.session };
  expect(() => workLeadClaim(l.db, run.id, builder, ask)).toThrow();
  const claimed = l.claim(run);
  expect(claimed.run).toMatchObject({
    state: "claimed",
    agent_id: "LEAD",
    fence: l.ticket().rev,
    candidate_id: l.candidate.id,
  });
  expect(claimed.rounds_max).toBe(2);
  expect(claimed.request.code).toBe("R-1");
  expect(workLeadPending(l.db)).toEqual([]);
  const by = { actor: l.boss.agent, role: null, now: 0 };
  expect(workLeadRenew(l.db, run.id, claimed.run.fence, by, l.boss.session)).toBeGreaterThan(0);
  let refused: unknown;
  try {
    workLeadRenew(l.db, run.id, claimed.run.fence + 1, by, l.boss.session);
  } catch (e) {
    refused = e;
  }
  expect(isKind(refused, "run_gone")).toBe(true);
  // The same claim again is a replay of it.
  const key = { key: "lead-claim-1", digest: new TextEncoder().encode("lead-claim-1") };
  const again = workLeadClaim(l.db, run.id, by, { ...key, session: l.boss.session });
  expect(again?.run.id).toBe(run.id);
});

test("a failed lead Run counts as a round and the next round opens, with journal entries", () => {
  const l = leadWorld();
  const out = l.round(null, "The agent's program ended with 2.");
  expect(out.run.state).toBe("failed");
  expect(l.used()).toBe(1);
  expect(l.log("lead_failed").map((e) => e.note)).toEqual(["The agent's program ended with 2."]);
  expect(l.runs().map((r) => [r.round, r.state])).toEqual([
    [1, "failed"],
    [2, "open"],
  ]);
  expect(l.ticket().waits).toBe("lead");
});

test("c4: once lead_rounds_max rounds are used (a failed and an expired Run), the Ticket waits for a person with the summary", () => {
  const l = leadWorld();
  l.round(null, "The model refused the task.");
  claimOpen(l);
  lapse(l);
  expect(l.used()).toBe(2);
  expect(l.log("lead_expired")).toHaveLength(1);
  const t = l.ticket();
  expect([t.state, t.waits]).toEqual(["review", "person"]);
  expect(t.note).toBe(
    "The lead used 2 of 2 rounds; a person decides. " +
      "Round 1: failed: The lead Run failed: The model refused the task. " +
      "Round 2: failed: The lead Run expired: its lease ended before a decision.",
  );
  expect(l.log("lead_limit").map((e) => e.note)).toEqual([t.note]);
  expect(workLeadPending(l.db)).toEqual([]);
  // A hand-off once the rounds are used goes to a person at once.
  l.sql((c) => c.run("UPDATE work_tickets SET waits=NULL WHERE id='T1'"));
  expect(l.open()).toBeNull();
  expect(l.ticket().waits).toBe("person");
  expect(l.log("lead_limit")).toHaveLength(2);
});

test("c4: the limit follows the project's lead_rounds_max, with each round's decision and reason", () => {
  const l = leadWorld();
  l.sql((c) =>
    c.run(
      "INSERT INTO settings(key,value,updated_at,updated_by) VALUES ('lead_rounds_max','1',1,'O')",
    ),
  );
  l.round(ASK);
  answer(l, 1);
  const t = l.ticket();
  expect(t.waits).toBe("person");
  expect(t.note).toBe(
    "The lead used 1 of 1 rounds; a person decides. Round 1: ask: Two readings of c1 fit the code.",
  );
  // The answer is kept even at the limit.
  expect(l.log("lead_answer").map((e) => e.note)).toEqual(["Option 1: index.html at the root"]);
});

test("c5: a person's answer to the lead's question is logged and opens the next round, which reads it", () => {
  const l = leadWorld();
  const asked = l.round(ASK);
  expect([asked.ticket.state, asked.ticket.waits]).toEqual(["review", "person"]);
  expect(asked.ticket.note).toBe("The lead asks: Which page counts as the index?");
  const view = workLeadOf(l.db, "T1");
  expect(view?.question).toMatchObject({
    round: 1,
    question: ASK.question,
    options: ASK.options,
    recommended: 2,
  });
  // Only one of the options.
  expect(() => answer(l, 3)).toThrow("`option` is not one of the options.");
  const t = answer(l, 2, "The root one is generated.");
  expect([t.state, t.waits]).toEqual(["review", "lead"]);
  expect(l.log("lead_answer").map((e) => [e.actor_id, e.note])).toEqual([
    ["B", "Option 2: public/index.html. The root one is generated."],
  ]);
  expect(l.runs().map((r) => [r.round, r.state])).toEqual([
    [1, "done"],
    [2, "open"],
  ]);
  const next = claimOpen(l);
  expect(next.run.round).toBe(2);
  const rounds = workLeadOf(l.db, "T1");
  expect(rounds?.question).toBeNull();
  expect(rounds?.rounds).toEqual([
    {
      round: 1,
      kind: "ask",
      reason: ASK.reason,
      question: ASK.question,
      options: ASK.options,
      recommended: 2,
      answer: { option: 2, text: "The root one is generated." },
      at: expect.any(Number),
    },
  ]);
  // The question is answered once.
  expect(() => answer(l, 1)).toThrow("The lead has no open question on this Ticket.");
});

test("an agent does not answer the lead's question", () => {
  const l = leadWorld();
  l.round(ASK);
  const t = l.ticket();
  expect(() =>
    workLeadAnswer(
      l.db,
      "T1",
      t.rev,
      { option: 1, text: null },
      { actor: l.boss.agent, role: null, now: 0 },
      l.lines(),
    ),
  ).toThrow();
});
