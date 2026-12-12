/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// B's word about an asked Request (no Rust reference): each move of the
// Request is queued for A without anyone calling `tell`; A shows every state
// that was delivered, and the end (done with the landed commits, cancelled
// with the last note) frees the waiting Ticket unless something else holds it.

import { expect, test } from "bun:test";
import { exec, get, inboxCode, linkedPair, passes, post, sendAsk, T1 } from "./ask-fed.ts";
import { webProfile } from "./runs.ts";
import { call, type Json, ok, type Team } from "./team.ts";

const SHA = "d".repeat(40);

/** Move B's Request `code` to `to` (with `note`), on the revision it has now. */
async function move(b: Team, code: string, to: string, note?: string): Promise<void> {
  const rev = (await get(b, b.alex, `/requests/${code}`)).rev;
  await ok(post(b, b.alex, `/requests/${code}/move`, { to, if_rev: rev, note }));
}

/** B's Request `code` is shaped and built: it has a spec; B has its only check profile `web`. */
async function toBuilding(b: Team, code: string): Promise<void> {
  await webProfile(b);
  await move(b, code, "shaping");
  const rev = (await get(b, b.alex, `/requests/${code}`)).rev;
  await ok(
    call(b.srv, "PUT", `/v1/projects/${b.name}/requests/${code}/spec`, b.alex, {
      spec: "Goal: the API.\nNon-goals: more.",
      if_rev: rev,
    }),
  );
  await move(b, code, "building");
}

/** The ask as A's Ticket shows it. */
const shown = async (a: Team): Promise<Json> => (await get(a, a.alex, T1)).ask as Json;

/** A Ticket of B's Request `code` that landed `sha`. */
async function landed(b: Team, code: string, title: string): Promise<void> {
  await ok(post(b, b.alex, `/requests/${code}/tickets`, { title }));
  exec(b, "UPDATE work_tickets SET state='done'");
  exec(b, "PRAGMA foreign_keys=OFF");
  exec(
    b,
    `INSERT INTO work_queue(ticket_id,accepted_rev,candidate_id,repo,url,branch,phase,head_sha)
      SELECT id,1,'none','r','u','main','done','${SHA}' FROM work_tickets`,
  );
  exec(b, "PRAGMA foreign_keys=ON");
}

test("every state of B's Request reaches A, and done frees the Ticket with the landed commits", async () => {
  const [a, b] = await linkedPair();
  await sendAsk(a, b);
  await passes([a, b]);
  const code = await inboxCode(b);
  await toBuilding(b, code);
  await passes([a, b]);
  expect(await shown(a)).toMatchObject({ state: "building", open: true });
  expect((await get(a, a.alex, T1)).state).toBe("backlog");
  await landed(b, code, "Add the route");
  await move(b, code, "done");
  await passes([a, b]);
  const t = await get(a, a.alex, T1);
  expect(t.state).toBe("ready");
  expect(t.ask).toMatchObject({
    open: false,
    outcome: "done",
    commits: [{ title: "Add the route", sha: SHA }],
  });
  a.srv.stop();
  b.srv.stop();
});

test("done delivers more than 100 landed Tickets", async () => {
  const [a, b] = await linkedPair();
  await sendAsk(a, b);
  await passes([a, b]);
  const code = await inboxCode(b);
  await toBuilding(b, code);
  for (let i = 0; i < 100; i++) {
    await ok(post(b, b.alex, `/requests/${code}/tickets`, { title: `Ticket ${i}` }));
  }
  await landed(b, code, "Last ticket");
  await move(b, code, "done");
  await passes([a, b]);
  const commits = (await shown(a)).commits as { title: string; sha: string }[];
  expect(commits).toHaveLength(101);
  expect(commits[100]).toEqual({ title: "Last ticket", sha: SHA });
  a.srv.stop();
  b.srv.stop();
});

test("the first move of B's Request is delivered at once", async () => {
  const [a, b] = await linkedPair();
  await sendAsk(a, b);
  await passes([a, b]);
  const code = await inboxCode(b);
  await move(b, code, "shaping");
  await passes([a, b]);
  expect(await shown(a)).toMatchObject({ state: "shaping" });
  expect(await shown(a)).toMatchObject({ open: true });
  a.srv.stop();
  b.srv.stop();
});

test("a cancelled Request frees the Ticket with its last note", async () => {
  const [a, b] = await linkedPair();
  await sendAsk(a, b);
  await passes([a, b]);
  const code = await inboxCode(b);
  await move(b, code, "cancelled", "Not this quarter.");
  await passes([a, b]);
  const t = await get(a, a.alex, T1);
  expect(t.state).toBe("ready");
  expect(t.ask).toMatchObject({ open: false, outcome: "cancelled", note: "Not this quarter." });
  a.srv.stop();
  b.srv.stop();
});

test("an outcome does not free a Ticket that something else still holds", async () => {
  const [a, b] = await linkedPair();
  await sendAsk(a, b);
  await ok(post(a, a.alex, "/requests/site/tickets", { title: "Other step" }));
  exec(
    a,
    `INSERT INTO work_blocks(ticket_id,blocked_by)
      SELECT x.id,y.id FROM work_tickets x, work_tickets y WHERE x.n=1 AND y.n=2`,
  );
  await passes([a, b]);
  const code = await inboxCode(b);
  await move(b, code, "cancelled", "No.");
  await passes([a, b]);
  const t = await get(a, a.alex, T1);
  expect(t.state).toBe("backlog");
  expect(t.ask).toMatchObject({ open: false, outcome: "cancelled" });
  a.srv.stop();
  b.srv.stop();
});
