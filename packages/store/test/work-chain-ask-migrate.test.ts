/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A project of v114 with Ticket asks opens at the chain ask version (v115)
// with its asks unchanged, and a Ticket's ask still holds its Ticket and ends
// as before.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { closeProject, openProject } from "../src/project/index.ts";
import { workTicketById } from "../src/project/work.ts";
import { workAskOrigin, workOpenAsk } from "../src/project/work-ask.ts";
import { PROJECT } from "../src/schema/index.ts";
import { ask, LA, LB, pair, pump, rows, tell } from "./ask-support.ts";
import { projectBelow } from "./migrate-support.ts";

const ASK_V114 = `link_id,id,ticket_id,title,text,asker,asker_name,peer_request,peer_state,outcome,
  outcome_data,created_at,updated_at,peer_op,previous_ask`;

test("a project of v117 keeps its Ticket asks, and a second open ask of a Ticket is refused", () => {
  expect(PROJECT.map(([v]) => v)).toContain(118);
  const path = projectBelow(118, (c) =>
    c.run(`
      INSERT INTO principals(id,name,kind,account_id,role,created_at)
        VALUES('A','alex','human','ACCOUNT','owner',1);
      INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
        VALUES('R','site','Site','building','P','RMSG','A',1,1);
      INSERT INTO work_tickets(id,request_id,n,title,profile,state,rev,thread_id,created_by,created_at,updated_at,criteria_rev,fence)
        VALUES('T1','R',1,'One','web','backlog',4,'M1','A',1,1,1,2);
      INSERT INTO work_asks(${ASK_V114})
        VALUES('L1','K1','T1','t','x','A','alex','B1','building',NULL,NULL,1,2,3,NULL),
              ('L1','K0','T1','t','x','A','alex','B0','done','done','{"commits":[]}',1,1,1,NULL);
      INSERT INTO work_ask_origins(request_id,link_id,ask_id,origin_project,origin_ticket,
          origin_title,asker,created_at) VALUES('R','L2','K9','beta','web#1','Page','bob',1);`),
  );
  const before = (db: Database) => db.query(`SELECT ${ASK_V114} FROM work_asks ORDER BY id`).all();
  const raw0 = new Database(path);
  const kept = before(raw0);
  raw0.close();

  closeProject(openProject(path));
  const raw = new Database(path);
  expect(before(raw)).toEqual(kept);
  expect(
    raw
      .query(
        "SELECT id, ticket_id, source_kind, rule_id, event_key, depth FROM work_asks ORDER BY id",
      )
      .all(),
  ).toEqual([
    { id: "K0", ticket_id: "T1", source_kind: null, rule_id: null, event_key: null, depth: 0 },
    { id: "K1", ticket_id: "T1", source_kind: null, rule_id: null, event_key: null, depth: 0 },
  ]);
  expect(raw.query("SELECT depth, chain_source FROM work_ask_origins").all()).toEqual([
    { depth: 0, chain_source: null },
  ]);
  // One open ask for a Ticket: the index still holds for Ticket asks.
  expect(() =>
    raw.run(`INSERT INTO work_asks(link_id,id,ticket_id,title,text,asker,asker_name,created_at,updated_at)
      VALUES('L1','K2','T1','t','x','A','alex',1,1)`),
  ).toThrow();
  // A row with neither a Ticket nor a source is refused.
  expect(() =>
    raw.run(`INSERT INTO work_asks(link_id,id,ticket_id,title,text,asker,asker_name,created_at,updated_at)
      VALUES('L1','K3',NULL,'t','x','A','alex',1,1)`),
  ).toThrow();
  // Open chain asks of one source hold no Ticket and do not collide.
  for (const id of ["C1", "C2"]) {
    raw.run(`INSERT INTO work_asks(link_id,id,ticket_id,title,text,asker,asker_name,created_at,updated_at,
        source_kind,source_id,rule_id,event_key,depth)
      VALUES('L1','${id}',NULL,'t','x','A','alex',1,1,'request','R','${id}','request_done:R',1)`);
  }
  raw.close();
});

test("a Ticket's ask still holds its Ticket and lets it go when it is done", () => {
  const { a, b, t } = pair();
  const k = ask(a, t);
  expect([k.ticket_id, k.source_kind, k.depth]).toEqual([t.id, null, 0]);
  expect(workTicketById(a.db, t.id)?.state).toBe("backlog");
  expect(workOpenAsk(a.db, t.id)?.id).toBe("K1");
  expect(pump(a, b, LB, 10_000)).toEqual(["offer"]);
  const r = rows<{ id: string }>(b, "SELECT request_id AS id FROM work_ask_origins")[0]?.id ?? "";
  expect(workAskOrigin(b.db, r)?.depth).toBe(0);
  expect(
    tell(a, LA, "K1", { request: "need", outcome: "done", data: '{"commits":[]}' }, 11_000),
  ).toBe(true);
  expect(workOpenAsk(a.db, t.id)).toBeNull();
  expect(workTicketById(a.db, t.id)?.state).toBe("ready");
  // No chain lines for a Ticket's ask.
  expect(rows(a, "SELECT count(*) AS n FROM work_chain_lines")).toEqual([{ n: 0 }]);
});
