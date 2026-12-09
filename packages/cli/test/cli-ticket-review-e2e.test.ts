/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu ticket move NAME review` sends the candidate of a Ready Ticket back to
// Review when it fits and its checks passed, and prints the refusal otherwise.

import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { creds, EXIT_ERROR, EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { projectId } from "./messaging-support.ts";

setDefaultTimeout(60_000);

const S = ["-p", "shop"];
const GREEN = '{"checks":[{"name":"test","exit":0}]}';

/** Ticket site#1 in Ready, as after a return for a fix: a done build is its fix source. */
async function returnedTicket(facts: string): Promise<Harness> {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  await fetch(`${h.srv.url}/v1/projects`, {
    method: "POST",
    headers: {
      "Hmu-Version": "1",
      "Content-Type": "application/json",
      Authorization: `Bearer ${creds.load(h.configDir())?.token}`,
    },
    body: JSON.stringify({ name: "shop" }),
  });
  await ok(h, [...S, "group", "new", "dev"]);
  await ok(h, [...S, "request", "new", "#dev", "Site:", "a", "page", "--text", "One page."]);
  await ok(h, [...S, "request", "move", "site", "shaping"]);
  const spec = join(h.dir, "SPEC.md");
  writeFileSync(spec, "Goal: one page.\n");
  await ok(h, [...S, "request", "spec", "site", "--file", spec]);
  await ok(h, [...S, "request", "move", "site", "building", "--if-rev", "3"]);
  await ok(h, [...S, "ticket", "new", "site", "Write", "the", "page", "-c", "index.html opens"]);
  await ok(h, [...S, "ticket", "move", "site#1", "ready"]);
  const db = getProjectDb(h.srv.state.projects, projectId(h, "shop"));
  const c = new Database(db.path);
  try {
    c.run("UPDATE work_tickets SET profile='web'");
    c.run(
      `INSERT INTO work_runs(id,ticket_id,purpose,fence,agent_id,session_id,device_id,mode,
              ticket_rev,criteria_rev,repo,repo_url,base,profile,profile_rev,state,lease_until,
              claim_key,created_at,family,base_sha,head_sha,ref,facts)
       SELECT 'BUILD1',id,'build',1,'x','x','x','plain',rev,criteria_rev,'app','/srv/app.git','main',
              'web',1,'done',0,'k',1,'codex',?1,?2,'hmu/t1',?3 FROM work_tickets`,
      ["b".repeat(40), "a".repeat(40), facts],
    );
    c.run("UPDATE work_tickets SET fix_source_id='BUILD1', fix_round=1");
  } finally {
    c.close();
  }
  return h;
}

test("hmu ticket move NAME review sends a Ready Ticket's candidate back to Review", async () => {
  const h = await returnedTicket(GREEN);
  expect(await ok(h, [...S, "ticket", "move", "site#1", "review"])).toBe("site#1 is in Review\n");
  const shown = await ok(h, [...S, "ticket", "show", "site#1"]);
  expect(shown).toContain("Review");
});

test("hmu ticket move NAME review prints the refusal for a candidate with a failed check", async () => {
  const h = await returnedTicket('{"checks":[{"name":"test","exit":1}]}');
  expect(await h.run([...S, "ticket", "move", "site#1", "review"])).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("A candidate with a green check is needed");
  expect(await ok(h, [...S, "ticket", "show", "site#1"])).toContain("Ready");
});
