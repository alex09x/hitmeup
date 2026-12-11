/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The review hand-off of a candidate that group review sent back from Done and
// a fix round returned unchanged: it is marked landed, with the group's exact
// send-back note, the Queue's landing record and the landed paths when known.
// Any other review hand-off has no landed fields.

import { expect, test } from "bun:test";
import { LANDED_PATHS_MAX, ReviewCandidate } from "@hitmeup/proto";
import { write } from "@hitmeup/store/src/conn.ts";
import { now } from "@hitmeup/store/src/project/index.ts";
import { sendBackTx } from "@hitmeup/store/src/project/request-groups-fix.ts";
import { getProjectDb } from "../src/projects.ts";
import { post } from "./board.ts";
import { queueDevice } from "./queue.ts";
import { build, finish, reviewSetup, verdict } from "./review.ts";
import { claim } from "./runs.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const BRANCH = "hmu/group/g1";
const LANDED = "c".repeat(40);
const PARENT = "d".repeat(40);
const NOTE = "The group review of group g1 found: index.html: The title is missing.";

const cand = (h: Json) => h.candidate as Json;

/**
 * Group g1 with a made branch; site#1 built, accepted and landed by the Queue as `LANDED` on
 * `PARENT` (`record`: false lands it with no recorded commit; `earlier`: an earlier landing of
 * the Ticket is recorded too); then group review sends it back with `landed` as the Queue's
 * per-Ticket files (the union over the Ticket's landings).
 */
async function sentBack(
  t: Team,
  landed: { ticket: string; files: string[] }[],
  { record = true, earlier = false } = {},
) {
  const [list, builder, rev] = await reviewSetup(t);
  const lander = await queueDevice(t, "lander", 3);
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/request-groups", t.alex, {
      groups: [{ requests: ["site"], reason: "One page." }],
    }),
  );
  await ok(post(t, lander, "/queue/branches", { repo: "web" }));
  await ok(post(t, lander, "/queue/branches/g1/made", { repo: "web" }));
  const first = await build(t, builder, list, "build", "end");
  const review = await ok(claim(t, rev, "review", list));
  await ok(post(t, rev, finish(review), verdict(review, "met", "met")));
  const db = getProjectDb(t.srv.state.projects, t.pid);
  write(db, (c) => {
    c.run("UPDATE work_tickets SET state='done'");
    if (earlier)
      c.query(
        `INSERT INTO work_queue(ticket_id, accepted_rev, candidate_id, repo, url, branch, phase,
           old_sha, head_sha, observed_sha, group_branch)
         SELECT id, rev, accepted_candidate_id, 'web', 'u', 'main', 'done', ?1, ?2, ?2, ?3
           FROM work_tickets`,
      ).run("e".repeat(40), "f".repeat(40), BRANCH);
    c.query(
      `INSERT INTO work_queue(ticket_id, accepted_rev, candidate_id, repo, url, branch, phase,
         old_sha, head_sha, observed_sha, group_branch)
       SELECT id, rev, accepted_candidate_id, 'web', 'u', 'main', 'done', ?1, ?2, ?2, ?3
         FROM work_tickets`,
    ).run(record ? PARENT : null, record ? LANDED : null, BRANCH);
    const row = c.query<{ id: string }, []>("SELECT id FROM request_groups").get();
    const group = { id: row?.id ?? "", code: "g1" };
    const problems = [{ file: "index.html", why: "The title is missing." }];
    sendBackTx(c, group, "review", "a".repeat(40), problems, landed, "reviewer", now(db));
  });
  return { list, builder, rev, first };
}

/** The fix of the returned Ticket ends unchanged; the review hand-off of the same candidate. */
async function unchangedReview(t: Team, s: Awaited<ReturnType<typeof sentBack>>): Promise<Json> {
  const fix = await ok(claim(t, s.builder, "fix", s.list));
  const head = (fix.previous as Json).head_sha;
  const same = {
    fence: (fix.run as Json).fence,
    key: "same",
    unchanged: { head_sha: head },
    report: "The landed change already does what the group review asks.",
  };
  await ok(post(t, s.builder, finish(fix), same));
  const h = await ok(claim(t, s.rev, "review2", s.list));
  expect((h.run as Json).purpose).toBe("review");
  expect(cand(h).id).toBe((s.first.run as Json).id);
  return h;
}

test("an unchanged returned candidate is marked landed with the exact send-back note", async () => {
  const t = await team();
  const h = await unchangedReview(
    t,
    await sentBack(t, [{ ticket: "site#1", files: ["index.html"] }]),
  );
  expect(cand(h).landed).toEqual({
    branch: BRANCH,
    ticket: "site#1",
    note: NOTE,
    head: LANDED,
    parent: PARENT,
    paths: ["index.html"],
  });
  expect(ReviewCandidate.safeParse(cand(h)).success).toBe(true);
});

test("the landed paths are omitted when the Queue did not report the Ticket's files", async () => {
  const t = await team();
  const h = await unchangedReview(t, await sentBack(t, []));
  const landed = cand(h).landed as Json;
  expect(landed.note).toBe(NOTE);
  expect("paths" in landed).toBe(false);
});

test("the landed paths are omitted when the Ticket's files span more than one landing", async () => {
  const t = await team();
  // The Queue's list is the union of both landings: it is not this landing's own.
  const files = [{ ticket: "site#1", files: ["about.html", "index.html"] }];
  const h = await unchangedReview(t, await sentBack(t, files, { earlier: true }));
  const landed = cand(h).landed as Json;
  expect([landed.head, landed.parent, landed.note]).toEqual([LANDED, PARENT, NOTE]);
  expect("paths" in landed).toBe(false);
});

test("the landed paths are omitted when the Queue's list may have been cut", async () => {
  const t = await team();
  const many = Array.from({ length: LANDED_PATHS_MAX }, (_, i) => `f${i}.txt`);
  const h = await unchangedReview(t, await sentBack(t, [{ ticket: "site#1", files: many }]));
  const landed = cand(h).landed as Json;
  expect(landed.head).toBe(LANDED);
  expect("paths" in landed).toBe(false);
});

test("a landing that recorded no commit is landed with no range", async () => {
  const t = await team();
  const h = await unchangedReview(t, await sentBack(t, [], { record: false }));
  expect(cand(h).landed).toMatchObject({ branch: BRANCH, note: NOTE, head: null, parent: null });
});

test("an ordinary review hand-off has no landed fields", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  await build(t, builder, list, "b1", "e1");
  const h = await ok(claim(t, rev, "r1", list));
  expect("landed" in cand(h)).toBe(false);
  expect(ReviewCandidate.safeParse(cand(h)).success).toBe(true);
});

test("the review of a new candidate built after the send-back has no landed fields", async () => {
  const t = await team();
  const s = await sentBack(t, [{ ticket: "site#1", files: ["index.html"] }]);
  await build(t, s.builder, s.list, "fix", "fixed");
  const h = await ok(claim(t, s.rev, "review2", s.list));
  expect(cand(h).id).not.toBe((s.first.run as Json).id);
  expect("landed" in cand(h)).toBe(false);
});
