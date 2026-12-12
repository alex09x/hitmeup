/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A project file from before the ocr record (v80) upgrades with its Runs
// unchanged, and a Run's ocr column starts empty.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { open } from "../src/conn.ts";
import * as migrate from "../src/migrate.ts";
import { closeProject, openProject } from "../src/project/index.ts";
import { runTx } from "../src/project/work-runs.ts";
import { PROJECT } from "../src/schema/index.ts";
import { tempDir } from "./support.ts";

const ROW = "SELECT * FROM work_runs WHERE id='R1'";

test("the ocr column is added to old Runs without changing them", () => {
  const path = join(tempDir(), "project.db");
  const before = PROJECT.findIndex(([v]) => v === 81);
  expect(before).toBeGreaterThan(0);
  const c = open(path);
  migrate.run(c, path, PROJECT.slice(0, before));
  c.run(`
    INSERT INTO meta(key,value) VALUES('project_id','P');
    INSERT INTO principals(id,name,kind,account_id,role,created_at)
      VALUES('A','alex','human','ACCOUNT','owner',1);
    INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
      VALUES('R','site','Site','building','P','RMSG','A',1,1);
    INSERT INTO work_tickets(id,request_id,n,title,profile,state,rev,thread_id,created_by,created_at,updated_at,criteria_rev,fence)
      VALUES('T1','R',1,'One','web','review',4,'M1','A',1,1,1,2);
    INSERT INTO work_runs(id,ticket_id,purpose,fence,agent_id,session_id,device_id,mode,
         ticket_rev,criteria_rev,repo,repo_url,base,profile,profile_rev,state,lease_until,
         claim_key,base_sha,head_sha,ref,created_at,ended_at,outcome,verdict)
      VALUES('R1','T1','review',1,'A','S','D','isolated',2,1,'web','/repo','main','web',1,'done',10,
         'c1','base','head','ref',1,2,'{"ticket_state":"review"}','{"criteria":[],"findings":[]}');`);
  const old = c.query(ROW).get();
  c.close();

  const db = openProject(path);
  closeProject(db);
  const raw = new Database(path);
  const now = raw.query(ROW).get() as Record<string, unknown>;
  expect(now.ocr).toBeNull();
  // Columns added by later migrations (v124 already_done, evidence, checked_sha; v125 rebase) are new too.
  const { ocr: _ocr, already_done: _a, evidence: _e, checked_sha: _c, rebase: _r, ...rest } = now;
  expect(rest).toEqual(old as Record<string, unknown>);
  // The Run reads back with no record, and one can be stored in the column.
  expect(runTx(raw, "R1")?.ocr).toBeNull();
  raw.run(`UPDATE work_runs SET ocr='{"ran":true,"secs":1}' WHERE id='R1'`);
  expect(runTx(raw, "R1")?.ocr).toBe('{"ran":true,"secs":1}');
  raw.close();
});
