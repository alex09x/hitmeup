/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A project file from before the usage of a Run was kept (v79, as the
// stand's data is) opens, keeps its Runs without a usage, and then stores
// and reads a Run's usage (hitmeup-store tests/run_usage.rs).

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { open } from "../src/conn.ts";
import * as migrate from "../src/migrate.ts";
import { closeProject, openProject } from "../src/project/index.ts";
import { workRunActivity } from "../src/project/work-run-activity.ts";
import { workRunUsage, workShapeRunUsage } from "../src/project/work-run-usage.ts";
import { PROJECT } from "../src/schema/index.ts";
import { tempDir } from "./support.ts";

/** Run `sql` on the file at `path` with a plain connection. */
function sql(path: string, text: string): void {
  const c = new Database(path);
  c.run(text);
  c.close();
}

/** The usage of `id` read through a fresh open of the file. */
function usageOf(path: string, id: string) {
  const db = openProject(path);
  try {
    return workRunUsage(db, id);
  } finally {
    closeProject(db);
  }
}

test("an older project file upgrades and a run keeps its last usage", () => {
  const path = join(tempDir(), "project.db");
  const before = PROJECT.findIndex(([v]) => v === 80);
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
         claim_key,base_sha,head_sha,ref,created_at,ended_at,outcome)
      VALUES('B1','T1','build',1,'A','S','D','isolated',2,1,'web','/repo','main','web',1,'done',10,
         'c1','base','head','ref',1,2,'{"ticket_state":"review"}');`);
  c.close();

  const db = openProject(path);
  // The Run from before has no usage: nothing, not zeros.
  expect(workRunUsage(db, "B1")).toBeNull();
  expect(workShapeRunUsage(db, "none")).toBeNull();
  expect(workRunActivity(db, "B1", 10).entries).toEqual([]);
  closeProject(db);

  // The values are kept as they were said: tokens, cost and its currency;
  // a value without a cost has no cost.
  sql(
    path,
    `INSERT INTO work_run_usage(run_id,used,size,cost_amount,cost_currency)
       VALUES('B1',1200,200000,0.0125,'USD');`,
  );
  expect(usageOf(path, "B1")).toEqual({
    used: 1200,
    size: 200000,
    cost: { amount: 0.0125, currency: "USD" },
  });
  sql(
    path,
    "UPDATE work_run_usage SET used=5, cost_amount=NULL, cost_currency=NULL WHERE run_id='B1';",
  );
  expect(usageOf(path, "B1")).toEqual({ used: 5, size: 200000 });
});
