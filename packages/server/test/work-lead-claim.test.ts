/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Lead Runs over the API: who may claim, what the hand-off carries, the
// renewal, and the expiry in the board's sweep.

import { expect, test } from "bun:test";
import { sweepRuns } from "../src/work/sweep.ts";
import { post } from "./board.ts";
import { leadBoard, leadPart, ticket1 } from "./lead.ts";
import { finish, verdict } from "./review.ts";
import { claim } from "./runs.ts";
import { expectError } from "./support.ts";
import { type Json, ok, team } from "./team.ts";

test("only an agent with the coordinator role can claim a lead Run", async () => {
  const t = await team();
  const b = await leadBoard(t);
  await b.open();
  // The builder holds a runner seat but not the role: the shape claim's role error.
  await expectError(await b.claimAs(b.builder), 403, "scope.forbidden");
  await expectError(await b.claimAs(b.reviewer), 403, "scope.forbidden");
  await expectError(await b.claimAs(t.bob), 403, "scope.forbidden");
  const h = await b.claim();
  expect((h.run as Json).purpose).toBe("lead");
});

test("with no lead Run waiting the claim finds nothing", async () => {
  const t = await team();
  const b = await leadBoard(t);
  expect((await ok(b.claimAs())).run).toBeNull();
});

test("the claim hands over the whole history of the Ticket", async () => {
  const t = await team();
  const b = await leadBoard(t, "cannot_check");
  // A review that could not check the criterion, and a second Ticket of the Request.
  const asked = await ok(claim(t, b.reviewer, "review", b.list));
  await ok(post(t, b.reviewer, finish(asked), verdict(asked, "v1", "cannot_check")));
  await ok(
    post(t, t.alex, "/requests/site/tickets", { title: "Link it", criteria: ["It links."] }),
  );
  const tk = await ticket1(t);
  await b.open();
  const h = await b.claim();
  const run = h.run as Json;
  expect([run.purpose, run.fence]).toEqual(["lead", (await ticket1(t)).rev]);
  expect(Number(run.lease_remaining_ms)).toBeGreaterThan(0);
  expect([h.round, h.rounds_max]).toEqual([1, 2]);
  const request = h.request as Json;
  expect([request.code, request.title]).toEqual(["site", "Site: a landing page"]);
  expect(String(request.spec)).toContain("Goal: one page.");
  const ticket = h.ticket as Json;
  expect(ticket).toMatchObject({
    name: "site#1",
    title: "Write the page",
    criteria: ["it opens"],
    profile: "web",
    blocked_by: [],
    cause: "cannot_check",
  });
  expect(ticket.candidate).toBe(tk.candidate);
  const runs = h.runs as Json[];
  expect(runs.map((r) => r.purpose)).toEqual(["build", "review"]);
  expect(runs[0]).toMatchObject({ state: "done", candidate: tk.candidate });
  expect(runs[1]?.candidate).toBe(tk.candidate);
  const verdicts = (runs[1]?.verdict as Json).criteria as Json[];
  expect(verdicts.map((c) => [c.id, c.outcome])).toEqual([["c1", "cannot_check"]]);
  // Made in a building Request with no blocker, site#2 is Ready at once.
  expect((h.tickets as Json[]).map((x) => [x.name, x.state])).toEqual([["site#2", "ready"]]);
  expect(h.earlier).toEqual([]);
  expect((h.repo as Json).name).toBe("web");
  expect((h.repo as Json).base).toBe("main");
  expect(String((h.repo as Json).base_sha)).toBe("a".repeat(40));
  expect(typeof h.run_limit_s).toBe("number");
});

test("the hand-off carries the review verdicts and the earlier rounds with their answers", async () => {
  const t = await team();
  const b = await leadBoard(t);
  // A first lead round that asks, and a person's answer.
  await b.open();
  let h = await b.claim();
  await b.end(h, {
    kind: "ask",
    reason: "Two plans fit.",
    question: "Which plan?",
    options: ["Plan A", "Plan B"],
    recommended: 2,
  });
  const asked = await ticket1(t);
  await ok(
    post(t, t.alex, "/requests/site/tickets/1/lead/answer", {
      option: 2,
      text: "B, please.",
      if_rev: asked.rev,
    }),
  );
  h = await b.claim();
  expect(h.round).toBe(2);
  const earlier = h.earlier as Json[];
  expect(earlier).toHaveLength(1);
  expect(earlier[0]).toMatchObject({
    round: 1,
    kind: "ask",
    reason: "Two plans fit.",
    question: "Which plan?",
    options: ["Plan A", "Plan B"],
    answer: { option: 2, text: "B, please." },
  });
  // The person's answer is a word on the Ticket too, in its journal.
  const log = ((await ticket1(t)).log ?? []) as Json[];
  expect(log.map((e) => e.op)).toContain("lead_answer");
});

test("a claim replayed with its key gives the same Run, another claim finds nothing", async () => {
  const t = await team();
  const b = await leadBoard(t);
  await b.open();
  const first = await ok(b.claimAs(b.boss, "same"));
  const again = await ok(b.claimAs(b.boss, "same"));
  expect((again.run as Json).id).toBe((first.run as Json).id);
  expect((await ok(b.claimAs(b.boss, "other"))).run).toBeNull();
});

test("a renewal keeps the lease and a stale fence is refused", async () => {
  const t = await team();
  const b = await leadBoard(t);
  await b.open();
  const h = await b.claim();
  const run = h.run as Json;
  const renewed = await ok(
    post(t, b.boss, `/lead-runs/${String(run.id)}/renew`, { fence: run.fence }),
  );
  expect(typeof renewed.lease_until).toBe("number");
  const stale = await post(t, b.boss, `/lead-runs/${String(run.id)}/renew`, {
    fence: Number(run.fence) + 1,
  });
  await expectError(stale, 410, "work.run_gone");
});

test("a lead Run that is not renewed expires, counts as a round and the next opens", async () => {
  const t = await team();
  const b = await leadBoard(t);
  await b.open();
  const h = await b.claim();
  t.srv.clock.advance(11 * 60_000);
  sweepRuns(t.srv.state);
  // The late end is refused; one round is used and the next waits for a claim.
  await expectError(await b.endAs(h, { failed: "late" }), 410, "work.run_gone");
  const lead = await leadPart(t);
  expect(lead).toMatchObject({ rounds_used: 1, rounds_max: 2 });
  expect((lead.latest as Json).kind).toBe("failed");
  expect((await ticket1(t)).waits).toBe("lead");
  expect(((await b.claim()).run as Json).purpose).toBe("lead");
  // The second round expires too: the limit is used and a person has the Ticket.
  t.srv.clock.advance(11 * 60_000);
  sweepRuns(t.srv.state);
  const tk = await ticket1(t);
  expect(tk.waits).toBe("person");
  expect(String(tk.note)).toContain("2 of 2 rounds");
});
