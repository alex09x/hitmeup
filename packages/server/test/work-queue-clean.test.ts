/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Run branches of closed Requests, as the Queue lists them for removal:
// nothing for an open Request, the branches of cancelled Tickets only with the
// whole Request closed, a branch a landing Ticket still refers to is held until
// that Ticket has landed, and a Request reported cleaned is not listed again.

import { expect, test } from "bun:test";
import { runClean } from "@hitmeup/proto";
import { write } from "@hitmeup/store/src/conn.ts";
import { getProjectDb } from "../src/projects.ts";
import { go, post, ticket } from "./board.ts";
import { queueDevice, step, take } from "./queue.ts";
import { allowed, claim, end, ready, runner } from "./runs.ts";
import { call, type Json, ok, team } from "./team.ts";

const prefix = "refs/heads/";

/** site#1 built and accepted, site#2 built and cancelled; the Queue device. */
async function stand() {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  const one = (await ok(claim(t, b, "build-1", list))).run as Json;
  await ok(end(t, b, one, "end-1", 0));
  await ticket(t, { title: "Second", criteria: ["it opens"], profile: "web" });
  // A Ticket with no blockers is Ready already.
  const two = (await ok(claim(t, b, "build-2", list))).run as Json;
  await ok(end(t, b, two, "end-2", 0));
  const db = getProjectDb(t.srv.state.projects, t.pid);
  write(db, (c) => c.run("UPDATE work_tickets SET state='cancelled' WHERE n=2"));
  await ok(go(t, t.alex, 1, "accepted"));
  const lander = await queueDevice(t, "lander", 5);
  const list_ = async (): Promise<runClean.ClosedRequest[]> => {
    const body = runClean.CleanupList.parse(
      await ok(post(t, lander, "/queue/cleanup", { repo: "web" })),
    );
    return body.requests;
  };
  const close = () => write(db, (c) => c.run("UPDATE work_requests SET state='done'"));
  const branch = (run: Json) => String(run.ref).slice(prefix.length);
  return { t, lander, db, one, two, list: list_, close, branch };
}

test("c1: nothing is listed for an open Request, its branches after it is closed", async () => {
  const s = await stand();
  expect(await s.list()).toEqual([]);
  s.close();
  const [site, ...rest] = await s.list();
  expect(rest).toEqual([]);
  expect(site?.request).toBe("site");
  expect(site?.closed_by).toBe("landed");
  const names = site?.branches.map((b) => b.branch);
  expect(names).toEqual([s.branch(s.one), s.branch(s.two)]);
  for (const n of names ?? []) expect(n.startsWith("hmu/")).toBe(true);
});

test("c1: a device that is not the Queue of the repository gets nothing", async () => {
  const s = await stand();
  const refused = await post(s.t, s.t.alex, "/queue/cleanup", { repo: "web" });
  expect(refused.status).toBeGreaterThanOrEqual(400);
});

test("c2: a branch a landing Ticket refers to is held until that Ticket has landed", async () => {
  const s = await stand();
  s.close();
  const held = (await s.list())[0]?.branches ?? [];
  expect(held.map((b) => [b.ticket, b.held, b.held_by])).toEqual([
    ["site#1", true, "site#1"],
    ["site#2", false, null],
  ]);
  const q = (await ok(take(s.t, s.lander, "one"))).entry as Json;
  expect((await s.list())[0]?.branches[0]?.held).toBe(true);
  const contained = { action: "contained", base: "a".repeat(40) };
  expect((await ok(step(s.t, s.lander, q, "contained", contained))).state).toBe("done");
  const landed = (await s.list())[0]?.branches ?? [];
  expect(landed.map((b) => [b.ticket, b.held, b.held_by])).toEqual([
    ["site#1", false, null],
    ["site#2", false, null],
  ]);
});

test("c3: the branch of a cancelled Ticket appears only once the whole Request is closed", async () => {
  const s = await stand();
  // The cancelled Ticket's Run is there, but its Request is open.
  expect(await s.list()).toEqual([]);
  s.close();
  const cancelled = (await s.list())[0]?.branches.find((b) => b.ticket === "site#2");
  expect(cancelled).toMatchObject({
    ticket_state: "cancelled",
    branch: s.branch(s.two),
    held: false,
  });
  write(s.db, (c) => c.run("UPDATE work_tickets SET state='superseded' WHERE n=2"));
  expect((await s.list())[0]?.branches.map((b) => b.ticket_state)).toContain("superseded");
});

test("c3: a Request of a group is closed when its group is released, not before", async () => {
  const s = await stand();
  await ok(
    call(s.t.srv, "POST", "/v1/projects/shop/request-groups", s.t.alex, {
      groups: [{ requests: ["site"], reason: "One page." }],
    }),
  );
  s.close();
  // Landed in the group's branch, not yet released.
  expect(await s.list()).toEqual([]);
  write(s.db, (c) => c.run("UPDATE request_groups SET state='done'"));
  expect((await s.list())[0]?.closed_by).toBe("group_released");
});

test("c4: a Request reported cleaned is not listed again", async () => {
  const s = await stand();
  const early = await post(s.t, s.lander, "/queue/cleanup/site/done", { repo: "web" });
  expect(early.status).toBe(422);
  s.close();
  expect(await s.list()).toHaveLength(1);
  // site#1 is still held by its landing Ticket: the report is refused, the Request stays listed.
  const held = await post(s.t, s.lander, "/queue/cleanup/site/done", { repo: "web" });
  expect(held.status).toBe(422);
  expect(await s.list()).toHaveLength(1);
  const q = (await ok(take(s.t, s.lander, "one"))).entry as Json;
  const contained = { action: "contained", base: "a".repeat(40) };
  await ok(step(s.t, s.lander, q, "contained", contained));
  const done = await ok(post(s.t, s.lander, "/queue/cleanup/site/done", { repo: "web" }));
  expect(runClean.CleanupDone.parse(done)).toEqual({ applied: true });
  expect(await s.list()).toEqual([]);
  const again = await ok(post(s.t, s.lander, "/queue/cleanup/site/done", { repo: "web" }));
  expect(again.applied).toBe(false);
  const missing = await post(s.t, s.lander, "/queue/cleanup/nope/done", { repo: "web" });
  expect(missing.status).toBe(422);
});
