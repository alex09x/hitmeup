/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// v097: an issue Request taken before codes stopped coming from the title keeps
// no title word in its code or in the line that opens its thread, while the
// Requests that need no hiding stay as they were.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { open } from "../src/conn.ts";
import { run } from "../src/migrate.ts";
import { closeProject, openProject } from "../src/project/index.ts";
import { PROJECT } from "../src/schema/index.ts";
import { tempDir } from "./support.ts";

const MARKER = "zebrafish";

test("pending and rejected issue Requests lose the title in their code and thread line", () => {
  const path = join(tempDir(), "old.db");
  const c = open(path);
  run(
    c,
    path,
    PROJECT.filter((m) => m[0] < 97),
  );
  c.close();
  const raw = new Database(path);
  raw.run(`
    INSERT INTO meta(key,value) VALUES('project_id','P');
    INSERT INTO principals(id,name,kind,account_id,role,created_at)
      VALUES('A','alex','human','ACCOUNT','owner',1);`);
  // Request id, code, approval (null: not an issue), seq of its first line.
  const made: [string, string, string | null, number][] = [
    ["R1", `${MARKER}-page`, "pending", 11],
    ["R2", `${MARKER}-bug`, "rejected", 12],
    ["R3", `${MARKER}-ok`, "approved", 13],
    ["R4", `${MARKER}-own`, "none", 14],
    ["R5", `${MARKER}-hand`, null, 15],
    // Its place in the log gives a code that another Request has already.
    ["R6", `${MARKER}-taken`, "pending", 16],
    ["R7", "iss16", null, 17],
  ];
  for (const [id, code, approval, seq] of made) {
    raw.run(
      `INSERT INTO messages(id,seq,chat_kind,chat_id,thread_id,sender_id,kind,body,selectors,created_at)
         VALUES (?1,?2,'group','P',?1,'A','text',?3,'[]',1)`,
      [`M${id}`, seq, `Request ${code}: issue #${seq} by stranger`],
    );
    raw.run(
      `INSERT INTO work_requests(id,code,title,text,state,chat_id,thread_id,created_by,created_at,updated_at,
           created_seq,issue_repo,issue_number,issue_url,issue_author,approval)
         VALUES (?1,?2,'T','X','inbox','P',?3,'A',1,1,?4,?5,?6,?7,?8,?9)`,
      [
        id,
        code,
        `M${id}`,
        seq,
        approval === null || id === "R5" ? null : "o/app",
        approval === null || id === "R5" ? null : seq,
        approval === null || id === "R5" ? null : `https://github.com/o/app/issues/${seq}`,
        approval === null || id === "R5" ? null : "stranger",
        approval ?? "none",
      ],
    );
  }
  raw.close();

  closeProject(openProject(path));

  const after = new Database(path);
  const codes = after
    .query<{ id: string; code: string; body: string }, []>(
      `SELECT r.id AS id, r.code AS code, m.body AS body
         FROM work_requests r JOIN messages m ON m.id=r.thread_id ORDER BY r.id`,
    )
    .all();
  const by = Object.fromEntries(codes.map((r) => [r.id, r]));
  // Pending and rejected: the code is from the log, the line says it, nothing of the title is left.
  expect(by.R1).toEqual({ id: "R1", code: "iss11", body: "Request iss11: issue #11 by stranger" });
  expect(by.R2).toEqual({ id: "R2", code: "iss12", body: "Request iss12: issue #12 by stranger" });
  // A Request that is open to agents keeps its code and its line.
  expect(by.R3?.code).toBe(`${MARKER}-ok`);
  expect(by.R4?.code).toBe(`${MARKER}-own`);
  expect(by.R5?.code).toBe(`${MARKER}-hand`);
  expect(by.R7?.code).toBe("iss16");
  // The code another Request has is not taken: the Request is left as it is, and nothing fails.
  expect(by.R6?.code).toBe(`${MARKER}-taken`);
  const hidden = [by.R1, by.R2].map((r) => `${r?.code} ${r?.body}`).join(" ");
  expect(hidden).not.toContain(MARKER);
  after.close();
});
