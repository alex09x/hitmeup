/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board's upgrade to v61 (hitmeup-store tests/work_upgrade.rs): green
// candidates are recovered, a returned build is kept only as a fix source.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { open } from "../src/conn.ts";
import { run } from "../src/migrate.ts";
import { openProject } from "../src/project/index.ts";
import { workTicket } from "../src/project/work.ts";
import { workSource } from "../src/project/work-sources.ts";
import { PROJECT } from "../src/schema/index.ts";
import { tempDir } from "./support.ts";

test("v61 recovers green candidates but keeps returned builds only as fix sources", () => {
  const path = join(tempDir(), "project.db");
  const c = open(path);
  run(c, path, PROJECT.slice(0, 60));
  c.run(`
            INSERT INTO meta(key,value) VALUES('project_id','P');
            INSERT INTO principals(id,name,kind,account_id,role,created_at)
              VALUES('A','alex','human','ACCOUNT','owner',1);
            INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
              VALUES('R','site','Site','building','P','RMSG','A',1,1);
            INSERT INTO work_tickets(id,request_id,n,title,profile,state,rev,thread_id,created_by,created_at,updated_at,criteria_rev,fence)
              VALUES('T1','R',1,'Green','web','review',4,'M1','A',1,1,1,2),
                    ('T2','R',2,'Returned','web','accepted',6,'M2','A',1,1,1,1),
                    ('T3','R',3,'Changed','web','review',4,'M3','A',1,1,2,1);
            INSERT INTO work_runs(id,ticket_id,purpose,fence,agent_id,session_id,device_id,mode,
                 ticket_rev,criteria_rev,repo,repo_url,base,profile,profile_rev,state,lease_until,
                 claim_key,base_sha,head_sha,ref,created_at,ended_at,outcome)
              SELECT 'B'||n,id,'build',1,'A','S','D','isolated',2,1,'web','/repo','main','web',1,'done',10,
                 'c'||n,'base','head','ref',1,2,'{"ticket_state":"review"}' FROM work_tickets;
            INSERT INTO work_runs(id,ticket_id,purpose,fence,agent_id,session_id,device_id,mode,
                 ticket_rev,criteria_rev,repo,repo_url,base,profile,profile_rev,state,lease_until,
                 claim_key,base_sha,head_sha,ref,created_at,ended_at,outcome)
              VALUES('RED','T1','fix',2,'A','S','D','isolated',3,1,'web','/repo','main','web',1,'done',10,
                 'red','base','red','red',3,4,'{"ticket_state":"ready"}');
            UPDATE work_tickets SET candidate_id='B2',accepted_candidate_id='B2' WHERE id='T2';
            INSERT INTO work_log(item_kind,item_id,rev,op,actor_id,from_state,to_state,created_at)
              VALUES('ticket','T2',4,'moved','A','review','ready',4);
        `);
  c.close();
  const db = openProject(path);
  const original = workSource(db, "B1");
  expect(original?.mode).toBe("isolated");
  expect(original?.provider ?? null).toBeNull();
  expect(workTicket(db, "R", 1)?.candidate_id).toBe("B1");
  const returned = workTicket(db, "R", 2);
  expect(returned?.state).toBe("review");
  expect(returned?.fix_round).toBe(1);
  expect(returned?.fix_source_id).toBe("B2");
  expect(returned?.candidate_id ?? null).toBeNull();
  expect(returned?.accepted_candidate_id ?? null).toBeNull();
  expect(workTicket(db, "R", 3)?.candidate_id ?? null).toBeNull();
});
