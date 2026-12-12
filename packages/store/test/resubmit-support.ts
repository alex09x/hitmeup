/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A board with a builder and a reviewer of two model families, and short ways
// to claim Runs and end them, for the tests of a fix round that changes no code.

import { Database } from "bun:sqlite";
import { createAgent } from "../src/project/agents.ts";
import { setClock } from "../src/project/index.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { type Ticket, workTicketById } from "../src/project/work.ts";
import { type End, type Said, workEndRun } from "../src/project/work-run-end.ts";
import { type Run, workRun } from "../src/project/work-runs.ts";
import { workAllowRunner } from "../src/project/work-setup.ts";
import { newBoard } from "./board-support.ts";
import { session } from "./worker-team-support.ts";

export const sha = (c: string) => c.repeat(40);
export const BASE = sha("b");
export const GREEN = '{"checks":[{"name":"test","exit":0}]}';

export interface Who {
  agent: string;
  device: string;
  session: string;
  family: string;
}

/** Project `P1` with Ticket `T1` (profile `web`), a builder (codex) and a reviewer (claude). */
export function resubmitWorld() {
  const b = newBoard();
  const db = b.db;
  let now = 1000;
  setClock(db, () => {
    now += 1;
    return now;
  });
  insertPrincipal(db, {
    id: "O",
    name: "olga",
    kind: "human",
    account_id: "acc-O",
    role: "owner",
    audit: false,
    about: null,
    created_at: 1,
    paused_at: null,
    removed_at: null,
    roles: [],
  });
  const sql = <T>(f: (c: Database) => T): T => {
    const c = new Database(db.path);
    try {
      return f(c);
    } finally {
      c.close();
    }
  };
  const who = (id: string, role: string, family: string, token: number): Who => {
    createAgent(
      db,
      {
        id,
        name: id.toLowerCase(),
        kind: "agent",
        account_id: null,
        role: "member",
        audit: false,
        about: null,
        created_at: 1,
        paused_at: null,
        removed_at: null,
        roles: [],
      },
      "acc-O",
      "O",
      1,
    );
    const device = `D-${id}`;
    sql((c) => {
      c.query(
        "INSERT INTO agent_devices(id,agent_id,epoch,name,public_key,fingerprint,store,created_at) VALUES (?1,?2,1,'d',?3,'f','keychain',1)",
      ).run(device, id, new Uint8Array(32).fill(token));
      c.query("INSERT INTO functional_roles(principal_id, role) VALUES (?1,?2)").run(id, role);
    });
    session(db, id, device, `S-${id}`, token);
    workAllowRunner(db, id, device, family, "O", 10);
    return { agent: id, device, session: `S-${id}`, family };
  };
  const builder = who("BLD", "builder", "codex", 1);
  const reviewer = who("REV", "reviewer", "claude", 2);
  b.building("R1", "R-1");
  b.ticket("T1", "R1");
  sql((c) => c.query("UPDATE work_tickets SET profile='web' WHERE id='T1'").run());
  let n = 0;
  const w = {
    b,
    db,
    sql,
    /** Another enrolled agent `id` with functional role `role` and model family `family`. */
    who,
    builder,
    reviewer,
    ticket: (): Ticket => {
      const t = workTicketById(db, "T1");
      if (t === null) throw new Error("no ticket");
      return t;
    },
    run: (id: string): Run => {
      const r = workRun(db, id);
      if (r === null) throw new Error(`no run ${id}`);
      return r;
    },
    /** What a Run's end is kept as. */
    said: (key: string, report: string): Said => ({
      answers: [],
      key,
      digest: new TextEncoder().encode(`${key}:${report}`),
      session_id: "",
      report,
      route: null,
    }),
    /** Claim as a Runner does: the Ticket moves, and the Run is live. */
    claim(
      purpose: "build" | "fix" | "review",
      who: Who,
      candidate: string | null = null,
      ticket = "T1",
    ): Run {
      n += 1;
      const id = `RUN${n}`;
      const t = workTicketById(db, ticket);
      if (t === null) throw new Error("no ticket");
      const to = purpose === "review" ? "review" : "running";
      sql((c) => {
        c.query(
          "UPDATE work_tickets SET state=?2, holder=?3, waits=NULL, fence=fence+1, rev=rev+1 WHERE id=?1",
        ).run(t.id, to, who.agent);
        c.query("UPDATE work_dispatch SET state='claimed' WHERE ticket_id=?1 AND state='open'").run(
          t.id,
        );
        c.query(
          `INSERT INTO work_runs(id,ticket_id,purpose,fence,agent_id,session_id,device_id,mode,
                   ticket_rev,criteria_rev,repo,repo_url,base,profile,profile_rev,state,lease_until,
                   claim_key,created_at,family,candidate_id)
           VALUES (?1,?2,?3,?4,?5,?6,?7,'plain',?8,?9,'app','/srv/app.git','main','web',1,'claimed',
                   999999,?10,1,?11,?12)`,
        ).run(
          id,
          t.id,
          purpose,
          t.fence + 1,
          who.agent,
          who.session,
          who.device,
          t.rev + 1,
          t.criteria_rev,
          `claim-${id}`,
          who.family,
          candidate,
        );
      });
      return w.run(id);
    },
    /** End Run `run` as `end` says, with `key` and `report`. */
    end(run: Run, who: Who, end: End, key = `end-${run.id}`, report = "report") {
      const said = { ...w.said(key, report), session_id: who.session };
      return workEndRun(
        db,
        run.id,
        run.fence,
        said,
        end,
        { actor: who.agent, role: null, now: 0 },
        {
          post: null,
          stuck_body: "stuck",
          body_chars: 4096,
        },
      );
    },
    /** A build that ends green with `facts`: the Ticket's candidate (head `h`). */
    built(facts = GREEN, h = sha("a")): Run {
      const run = w.claim("build", builder);
      w.end(run, builder, {
        kind: "result",
        base_sha: BASE,
        head_sha: h,
        ref_name: "hmu/t1",
        facts,
        green: true,
        author: { name: "Bob", email: "bob@example.org" },
      });
      return w.run(run.id);
    },
    /** A review that says `outcome` on the Ticket's candidate, as the reviewer. */
    reviewed(outcome: "met" | "not_met"): Run {
      const t = w.ticket();
      const build = w.run(t.candidate_id ?? "");
      const run = w.claim("review", reviewer, build.id);
      w.end(run, reviewer, {
        kind: "review",
        candidate: build.id,
        base_sha: build.base_sha ?? "",
        head_sha: build.head_sha ?? "",
        verdict: "Not enough.",
        outcome,
      });
      return w.run(run.id);
    },
    /** A fix Run of the Ticket, claimed by the builder. */
    fix: (): Run => w.claim("fix", builder),
  };
  return w;
}

export type World = ReturnType<typeof resubmitWorld>;
