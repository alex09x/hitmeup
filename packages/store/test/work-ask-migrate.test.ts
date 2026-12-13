/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A project file written by the schema before asks (v81) opens and migrates
// with everything in it unchanged, and gets the empty ask tables.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { open } from "../src/conn.ts";
import * as migrate from "../src/migrate.ts";
import { closeProject, openProject } from "../src/project/index.ts";
import { PROJECT } from "../src/schema/index.ts";
import { tempDir } from "./support.ts";

// (A link's alias is normalized by every open, as before this version: it is left out.)
const KEPT = [
  "principals",
  "work_requests",
  "work_tickets",
  "work_delegations",
  "work_peer_outbox",
];
const ASK = ["work_asks", "work_ask_origins", "work_ask_messages", "work_ask_outbox"];

test("a project of v81 migrates to the ask tables without loss", () => {
  const path = join(tempDir(), "project.db");
  const at = PROJECT.findIndex(([v]) => v === 82);
  expect(at).toBeGreaterThan(0);
  const c = open(path);
  migrate.run(c, path, PROJECT.slice(0, at));
  c.run(`
    INSERT INTO meta(key,value) VALUES('project_id','P');
    INSERT INTO principals(id,name,kind,account_id,role,created_at)
      VALUES('A','alex','human','ACCOUNT','owner',1);
    INSERT INTO links(id, peer_project_id, peer_name, peer_url, peer_keys, share_out, share_in, allow_dm,
        state, created_by, created_at, peer_link_id)
      VALUES ('L1','PEER','shop','https://peer','[]','[]','[]',0,'active','A',1,'PL');
    INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
      VALUES('R','site','Site','building','P','RMSG','A',1,1);
    INSERT INTO work_tickets(id,request_id,n,title,profile,state,rev,thread_id,created_by,created_at,updated_at,criteria_rev,fence)
      VALUES('T1','R',1,'One','web','ready',4,'M1','A',1,1,1,2);
    INSERT INTO work_delegations(id,link_id,direction,generation,ticket_id,ticket_rev,local_ticket,mapping,repo,url,
        branch,expected_base,actor,state,brief,updated_at)
      VALUES('D1','L1','out',1,'T1',4,'T1','m','web','/repo','main','base','A','offered','{}',1);
    INSERT INTO work_peer_outbox(link_id,delegation_id,direction,generation,event,next_at)
      VALUES('L1','D1','out',1,'{"event":{"kind":"offer"}}',7);`);
  // (The columns a later version added to work_requests are left out, too:
  // the issue columns, approval and auto in bfde8573, priority in 0f52c0c4.)
  const LATER = [
    "issue_repo",
    "issue_number",
    "issue_url",
    "issue_author",
    "approval",
    "auto",
    "priority",
  ];
  const dump = (db: Database) =>
    KEPT.map((t) =>
      db
        .query(`SELECT * FROM ${t} ORDER BY 1`)
        .all()
        .map((row) => {
          const r = { ...(row as Record<string, unknown>) };
          if (t === "work_requests") for (const k of LATER) delete r[k];
          // Columns later versions added to work_tickets, each with a default:
          // escalated in b44c8da7 (v105), lead_rounds in 19759d83 (v115),
          // review_returns in 0d99bcea (v119), group_reopens in v138.
          if (t === "work_tickets") {
            delete r.escalated;
            delete r.lead_rounds;
            delete r.review_returns;
            delete r.group_reopens;
            delete r.review_rounds;
            delete r.review_cap_fix;
          }
          return r;
        }),
    );
  const before = dump(c);
  c.close();

  const db = openProject(path);
  closeProject(db);
  const raw = new Database(path);
  expect(dump(raw)).toEqual(before);
  expect(
    raw
      .query("SELECT count(*) AS n FROM work_tickets WHERE review_rounds<>0 OR review_cap_fix<>0")
      .get(),
  ).toEqual({ n: 0 });
  for (const t of ASK) {
    // The migration creates each ask table, and it starts empty.
    expect(
      raw.query("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t),
    ).toEqual({ name: t });
    expect(raw.query(`SELECT count(*) AS n FROM ${t}`).get()).toEqual({ n: 0 });
  }
  const version = raw.query("SELECT value FROM meta WHERE key='schema_version'").get() as {
    value: string;
  };
  expect(Number(version.value)).toBe(PROJECT[PROJECT.length - 1]?.[0] ?? 0);
  // One open ask for a Ticket: the index holds.
  raw.run(`INSERT INTO work_asks(link_id,id,ticket_id,title,text,asker,asker_name,created_at,updated_at)
    VALUES('L1','K1','T1','t','x','A','alex',1,1)`);
  expect(() =>
    raw.run(`INSERT INTO work_asks(link_id,id,ticket_id,title,text,asker,asker_name,created_at,updated_at)
      VALUES('L1','K2','T1','t','x','A','alex',1,1)`),
  ).toThrow();
  raw.close();
});

test("a project already at v82 gets the peer operation column and keeps its asks", () => {
  const path = join(tempDir(), "project.db");
  const at = PROJECT.findIndex(([v]) => v === 83);
  expect(at).toBeGreaterThan(0);
  const c = open(path);
  migrate.run(c, path, PROJECT.slice(0, at));
  const columns = (db: Database) =>
    db
      .query<{ name: string }, []>("PRAGMA table_info(work_asks)")
      .all()
      .map((r) => r.name);
  expect(columns(c)).not.toContain("peer_op");
  c.run(`
    INSERT INTO meta(key,value) VALUES('project_id','P');
    INSERT INTO principals(id,name,kind,account_id,role,created_at)
      VALUES('A','alex','human','ACCOUNT','owner',1);
    INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
      VALUES('R','site','Site','building','P','RMSG','A',1,1);
    INSERT INTO work_tickets(id,request_id,n,title,profile,state,rev,thread_id,created_by,created_at,updated_at,criteria_rev,fence)
      VALUES('T1','R',1,'One','web','backlog',4,'M1','A',1,1,1,2);
    INSERT INTO work_asks(link_id,id,ticket_id,title,text,asker,asker_name,peer_state,created_at,updated_at)
      VALUES('L1','K1','T1','t','x','A','alex','building',1,1);`);
  c.close();

  const db = openProject(path);
  closeProject(db);
  const raw = new Database(path);
  expect(columns(raw)).toContain("peer_op");
  expect(raw.query("SELECT id, peer_state, peer_op FROM work_asks").all()).toEqual([
    { id: "K1", peer_state: "building", peer_op: 0 },
  ]);
  raw.close();
});
