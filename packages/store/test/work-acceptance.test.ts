/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Who accepted a candidate is read from the Ticket's journal.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { open } from "../src/conn.ts";
import { run } from "../src/migrate.ts";
import { openProject } from "../src/project/index.ts";
import { workPersonAccepted } from "../src/project/work-acceptance.ts";
import { PROJECT } from "../src/schema/index.ts";
import { tempDir } from "./support.ts";

test("a candidate counts as accepted by a person only for a human's move to Accepted", () => {
  const path = join(tempDir(), "project.db");
  const c = open(path);
  run(c, path, PROJECT);
  c.run(`
    INSERT INTO meta(key,value) VALUES('project_id','P');
    INSERT INTO principals(id,name,kind,account_id,role,created_at)
      VALUES('H','alex','human','ACCOUNT','owner',1);
    INSERT INTO principals(id,name,kind,account_id,role,created_at)
      VALUES('G','bot','agent','ACCOUNT2','member',1);
    INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
      VALUES('R','site','Site','building','P','RMSG','H',1,1);
    INSERT INTO work_tickets(id,request_id,n,title,profile,state,rev,thread_id,created_by,created_at,updated_at,criteria_rev,fence)
      VALUES('T1','R',1,'By person','web','accepted',4,'M1','H',1,1,1,1),
            ('T2','R',2,'By agent','web','accepted',4,'M2','H',1,1,1,1),
            ('T3','R',3,'Never','web','accepted',4,'M3','H',1,1,1,1);
    INSERT INTO work_runs(id,ticket_id,purpose,fence,agent_id,session_id,device_id,mode,
         ticket_rev,criteria_rev,repo,repo_url,base,profile,profile_rev,state,lease_until,
         claim_key,base_sha,head_sha,ref,created_at,ended_at,outcome)
      SELECT 'B'||n,id,'build',1,'G','S','D','isolated',2,1,'web','/repo','main','web',1,'done',10,
         'c'||n,'base','head','ref',2,3,'{}' FROM work_tickets;
    UPDATE work_tickets SET accepted_candidate_id='B'||n;
    INSERT INTO work_log(item_kind,item_id,rev,op,actor_id,from_state,to_state,created_at)
      VALUES('ticket','T1',4,'moved','H','review','accepted',5),
            ('ticket','T2',4,'moved','G','review','accepted',5);
  `);
  c.close();
  const db = openProject(path);
  expect(workPersonAccepted(db, "T1", "B1")).toBe(true);
  expect(workPersonAccepted(db, "T1", "B2")).toBe(false);
  expect(workPersonAccepted(db, "T2", "B2")).toBe(false);
  expect(workPersonAccepted(db, "T3", "B3")).toBe(false);
});
