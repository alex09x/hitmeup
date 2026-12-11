/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The earlier acceptance of a Ticket: by a person and by the lead, with notes.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { open } from "../src/conn.ts";
import { run } from "../src/migrate.ts";
import { openProject } from "../src/project/index.ts";
import { workAcceptances } from "../src/project/work-acceptance-note.ts";
import { PROJECT } from "../src/schema/index.ts";
import { tempDir } from "./support.ts";

test("the reader gives the latest acceptance by a person and by the lead, with notes", () => {
  const path = join(tempDir(), "project.db");
  const c = open(path);
  run(c, path, PROJECT);
  c.run(`
    INSERT INTO meta(key,value) VALUES('project_id','P');
    INSERT INTO principals(id,name,kind,account_id,role,created_at)
      VALUES('H','alex','human','ACCOUNT','owner',1);
    INSERT INTO principals(id,name,kind,account_id,role,created_at)
      VALUES('G','lead','agent','ACCOUNT2','member',1);
    INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
      VALUES('R','site','Site','building','P','RMSG','H',1,1);
    INSERT INTO work_tickets(id,request_id,n,title,profile,state,rev,thread_id,created_by,created_at,updated_at,criteria_rev,fence)
      VALUES('T1','R',1,'Accepted','web','accepted',4,'M1','H',1,1,1,1),
            ('T2','R',2,'Never','web','review',4,'M2','H',1,1,1,1);
    INSERT INTO work_runs(id,ticket_id,purpose,fence,agent_id,session_id,device_id,mode,
         ticket_rev,criteria_rev,repo,repo_url,base,profile,profile_rev,state,lease_until,
         claim_key,base_sha,head_sha,ref,created_at,ended_at,outcome)
      VALUES('B1','T1','build',1,'G','S','D','isolated',2,1,'web','/repo','main','web',1,'done',10,
         'c1','base','head1','ref',2,3,'{}');
    INSERT INTO work_runs(id,ticket_id,purpose,fence,agent_id,session_id,device_id,mode,
         ticket_rev,criteria_rev,repo,repo_url,base,profile,profile_rev,state,lease_until,
         claim_key,base_sha,head_sha,ref,created_at,ended_at,outcome,candidate_id,verdict)
      VALUES('V1','T1','review',2,'G','S','D','isolated',2,1,'web','/repo','main','web',1,'done',10,
         'c2','base','head1','ref',4,5,'{}','B1','{"criteria":[]}');
    INSERT INTO work_runs(id,ticket_id,purpose,fence,agent_id,session_id,device_id,mode,
         ticket_rev,criteria_rev,repo,repo_url,base,profile,profile_rev,state,lease_until,
         claim_key,base_sha,head_sha,ref,created_at,ended_at,outcome,candidate_id,verdict)
      VALUES('V2','T1','review',3,'G','S','D','isolated',2,1,'web','/repo','main','web',1,'done',10,
         'c3','base','head1','ref',8,9,'{}','B1','{"later":true}');
    INSERT INTO work_log(item_kind,item_id,rev,op,actor_id,from_state,to_state,note,created_at)
      VALUES('ticket','T1',3,'moved','H','review','accepted','first note',6),
            ('ticket','T1',4,'moved','H','review','accepted','person note',7),
            ('ticket','T1',5,'lead_accept','G','review','accepted','lead note',8);
  `);
  c.close();
  const db = openProject(path);
  const a = workAcceptances(db, "T1");
  expect(a.person?.note).toBe("person note");
  expect(a.person?.head_sha).toBe("head1");
  // V2 ended after both acceptances (7, 8) for the same head: it must not be chosen.
  expect(a.person?.verdict).toEqual({ criteria: [] });
  expect(a.lead?.verdict).toEqual({ criteria: [] });
  expect(a.lead?.note).toBe("lead note");
  expect(a.lead?.by).toBe("G");
  const never = workAcceptances(db, "T2");
  expect(never.person).toBeNull();
  expect(never.lead).toBeNull();
});
