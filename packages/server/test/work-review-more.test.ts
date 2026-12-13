/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Reviews: conflict evidence, check records, routes, fix rounds, refusals
// and the reviewer roster (hitmeup-server tests/work_review/conflict_base.rs,
// evidence.rs, fix_rounds.rs, refusal.rs and roster.rs).

import { expect, test } from "bun:test";
import { refused, review } from "@hitmeup/proto";
import { BASE, get, go, post, send, thread } from "./board.ts";
import { queueDevice, step, take } from "./queue.ts";
import { build, finish, reviewSetup, verdict } from "./review.ts";
import { claim, endBody } from "./runs.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const ticket1 = (t: Team) => get(t, t.alex, "/requests/site/tickets/1");
const criteriaOf = (v: Json) => ((v.review as Json).verdict as Json).criteria as Json[];

test("the server requires exactly the criteria in the hand-off", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  const ordinary = await ok(claim(t, rev, "ordinary", list));
  const extra = verdict(ordinary, "extra", "met");
  criteriaOf(extra).push({ id: "preserve_base", outcome: "met" });
  await expectError(await post(t, rev, finish(ordinary), extra), 400, "request.invalid");
  await ok(go(t, t.alex, 1, "ready"));
  const fix = await ok(claim(t, builder, "fix", list));
  const result = endBody(fix.run as Json, "fix-end", 0);
  (result.result as Json).conflicts = [
    { base: "a".repeat(40), paths: ["NOTES.md"], diff: "-hitmeup" },
  ];
  await ok(post(t, builder, finish(fix), result));
  const h = await ok(claim(t, rev, "review", list));
  expect((((h.ticket as Json).criteria as Json[])[1] as Json).id).toBe("preserve_base");
  const v = verdict(h, "try", "met");
  ((v.review as Json).verdict as Json).findings = [];
  await expectError(await post(t, rev, finish(h), v), 400, "request.invalid");
  criteriaOf(v).push({ id: "preserve_base", outcome: "cannot_check" });
  const ended = await ok(post(t, rev, finish(h), v));
  expect([ended.ticket_state, ended.waits]).toEqual(["review", "person"]);
});

test("unavailable conflict evidence goes to the lead even when checks fail", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  await ok(go(t, t.alex, 1, "ready"));
  const fix = await ok(claim(t, builder, "fix", list));
  const result = endBody(fix.run as Json, "fix-end", 1);
  (result.result as Json).conflicts = [{ base: "a".repeat(40), paths: ["NOTES.md"], diff: null }];
  const ended = await ok(post(t, builder, finish(fix), result));
  expect([ended.ticket_state, ended.waits]).toEqual(["review", "lead"]);
  expect(((((ended.run as Json).facts as Json).checks as Json[])[0] as Json).exit).toBe(1);
  for (const [who, k] of [
    [builder, "no-built-fix"],
    [rev, "no-auto-review"],
  ] as const) {
    expect((await ok(claim(t, who, k, list))).run).toBeNull();
  }
  const tk = await ticket1(t);
  expect(tk.candidate).toBe((fix.run as Json).id);
  expect(String(tk.note)).toContain("full base diff is unavailable");
});

test("an over-budget conflict still records a candidate and waits for the lead", async () => {
  const t = await team();
  const [list, builder] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  await ok(go(t, t.alex, 1, "ready"));
  const fix = await ok(claim(t, builder, "fix", list));
  const result = endBody(fix.run as Json, "fix-end", 0);
  (result.result as Json).conflicts = [
    { base: "a".repeat(40), paths: ["NOTES.md"], diff: "x".repeat(review.CONFLICT_EVIDENCE_BYTES) },
  ];
  const ended = await ok(post(t, builder, finish(fix), result));
  expect([ended.ticket_state, ended.waits]).toEqual(["review", "lead"]);
  const facts = (ended.run as Json).facts as Json;
  expect("conflicts" in facts && facts.conflicts === null).toBe(true);
});

test("a review receives the actual argv, outcome, duration and bounded output", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  const claimed = await ok(claim(t, builder, "evidence", list));
  const body = endBody(claimed.run as Json, "evidence-end", 0);
  const check = ((body.result as Json).checks as Json[])[0] as Json;
  Object.assign(check, { tail: `${"é".repeat(700)} — 21 tests passed`, secs: 2.5 });
  const id = String((claimed.run as Json).id);
  await ok(post(t, builder, `/runs/${id}/end`, body));
  const handoff = await ok(claim(t, rev, "review-evidence", list));
  const cand = handoff.candidate as Json;
  expect([cand.id, cand.head_sha]).toEqual([id, "b".repeat(40)]);
  const record = (cand.checks as Json[])[0] as Json;
  expect([record.argv, record.status, record.exit, record.secs]).toEqual([
    ["true"],
    "passed",
    0,
    2.5,
  ]);
  const tail = String(record.output);
  expect([...tail].length).toBe(600);
  expect(tail.endsWith("21 tests passed")).toBe(true);
});

test("a run keeps the model its machine chose and the thread names it", async () => {
  const t = await team();
  const [list, builder] = await reviewSetup(t);
  const claimed = await ok(claim(t, builder, "routed", list));
  const path = `/runs/${String((claimed.run as Json).id)}/end`;
  const route = {
    tool: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    source: "jev",
    confidence: 0.85,
    second: { model: "claude-haiku-5-5", probability: 0.15 },
    sent_to: "api.typesafe.ai",
    quota: { weekly_left: 0.41, resets_at: 1_796_000_000 },
  };
  const body = endBody(claimed.run as Json, "routed-end", 0);
  const bad = { ...body, route: { tool: "claude", model: "m", effort: "max", source: "jev" } };
  const r = await post(t, builder, path, bad);
  expect(r.status >= 400 && r.status < 500).toBe(true);
  await ok(post(t, builder, path, { ...body, route }));
  // The same end again answers as before and keeps the first route.
  await ok(post(t, builder, path, { ...body, route }));
  const tk = await ticket1(t);
  const summary = "claude claude-opus-5-5, effort high, chosen by Jev (confidence 0.85)";
  expect(((tk.runs as Json[])[0] as Json).route).toEqual({ ...route, summary });
  const lines = await thread(t, t.alex, tk.thread_id);
  expect(lines.some((l) => l.includes(`Model: ${summary}.`))).toBe(true);
  // The Board card shows the route of the Ticket's newest Run.
  const board = await get(t, t.alex, "/board");
  const card = (((board.requests as Json[])[0] as Json).tickets as Json[])[0] as Json;
  expect((card.route as Json).summary).toBe(summary);
});

/** Build, review not met; the Ticket's state after the review. */
async function round(t: Team, [list, builder, rev]: readonly [unknown, string, string], n: number) {
  await build(t, builder, list, `b${n}`, `e${n}`);
  const h = await ok(claim(t, rev, `r${n}`, list));
  return (await ok(post(t, rev, finish(h), verdict(h, `v${n}`, "not_met")))).ticket_state;
}

test("two returns open fix rounds, then review pauses and a person sees what is not met", async () => {
  const t = await team();
  const who = await reviewSetup(t);
  for (const n of [0, 1, 2]) expect(await round(t, who, n)).toBe(n === 2 ? "review" : "ready");
  const tk = await ticket1(t);
  expect([tk.fix_round, tk.max_fix_rounds, tk.waits, tk.escalated]).toEqual([
    2,
    2,
    "person",
    false,
  ]);
  const open = [{ id: "c1", reason: "The main heading is missing" }];
  expect(tk.open_criteria).toEqual(open);
  expect((await ok(claim(t, who[1], "next", who[0]))).run).toBeNull();
  const item = ((await get(t, t.alex, "/waiting")).items ?? []).find(
    (i) => i.name === "site#1",
  ) as Json;
  expect(item.open).toEqual(open);
  // An agent may not send it back. A person's return at the limit keeps the
  // round and is the stronger agent's fix (c91180d1); the stronger build that
  // fails review goes to a person again, who may return it once more.
  await expectError(await go(t, who[1], 1, "ready"), 422, "work.move_refused");
  // The cumulative cap is independent of escalation. A person grants a new cycle.
  await ok(post(t, t.alex, "/requests/site/tickets/1/review-rounds/reset", { if_rev: tk.rev }));
  const back = await ok(go(t, t.alex, 1, "ready"));
  expect([back.fix_round, back.escalated]).toEqual([2, true]);
  expect(await round(t, who, 4)).toBe("review");
  expect((await ok(go(t, t.alex, 1, "accepted"))).state).toBe("accepted");
});

test("the revised candidate can pass with a nonblocking observation", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  await round(t, [list, builder, rev], 0);
  await build(t, builder, list, "revision-build", "revision-end");
  const h = await ok(claim(t, rev, "revision-review", list));
  expect((h.candidate as Json).previous_review).toMatchObject({ same_criteria: true });
  const v = verdict(h, "revision-verdict", "met");
  ((v.review as Json).verdict as Json).observations = [
    {
      path: "index.html",
      line: 2,
      text: "Consider a more descriptive example.",
      severity: "minor",
    },
  ];
  expect((await ok(post(t, rev, finish(h), v))).ticket_state).toBe("accepted");
  expect((await ok(post(t, rev, finish(h), v))).ticket_state).toBe("accepted");
  const followup = await get(t, t.alex, "/requests/site/tickets/2");
  // The follow-up waits in Backlog for its source Ticket to land (followblock#1).
  expect(followup.state).toBe("backlog");
});

test("an admin sets the fix rounds within the escalation limits", async () => {
  const t = await team();
  const who = await reviewSetup(t);
  const set = (token: string, n: number) =>
    send(t, "PUT", token, "/fix-rounds", { max_fix_rounds: n });
  expect((await get(t, t.bob, "/fix-rounds")).max_fix_rounds).toBe(2);
  expect((await set(t.bob, 1)).ok).toBe(false);
  expect((await set(t.alex, 10)).ok).toBe(false);
  expect((await ok(set(t.alex, 1))).max_fix_rounds).toBe(1);
  expect(await round(t, who, 0)).toBe("ready");
  expect(await round(t, who, 1)).toBe("review");
});

const REASONS = [
  "no enabled agent of another family than the build's (anthropic) may review it",
  "the openai weekly limit has 4 % left, under the floor of 10 %",
  "every agent that may take this work is over its weekly limit",
  "the agent codex-acp is not connected: no ACP answer",
  "the command of the agent codex awaits approval on the machine",
];

test("a refused review shows the reason and never counts as failed", async () => {
  const t = await team();
  const [list, builder, rev] = await reviewSetup(t);
  await build(t, builder, list, "b", "e");
  for (const [n, reason] of REASONS.entries()) {
    const h = await ok(claim(t, rev, `r${n}`, list));
    expect((h.run as Json).purpose).toBe("review");
    const done = await ok(
      post(t, rev, finish(h), {
        fence: (h.run as Json).fence,
        key: `x${n}`,
        failed: refused(reason),
      }),
    );
    expect([done.ticket_state, done.waits]).toEqual(["review", null]);
    expect((await ticket1(t)).wait_reason).toBe(reason);
  }
  const h = await ok(claim(t, rev, "last", list));
  expect((h.run as Json).purpose).toBe("review");
  expect((await ticket1(t)).wait_reason).toBeNull();
});

for (const loss of ["seat", "device"]) {
  test(`losing the last eligible reviewer's ${loss} hands the open review to a person`, async () => {
    const t = await team();
    const [list, builder, rev] = await reviewSetup(t);
    await build(t, builder, list, "build", "end");
    let path = "/groups/ops/members/reviewer";
    if (loss === "device") {
      const d = ((await get(t, t.alex, "/runners")).items ?? []).find(
        (r) => r.agent === "reviewer",
      ) as Json;
      path = `/runners/reviewer/${String(d.device_id)}`;
    }
    expect((await call(t.srv, "DELETE", `${BASE}${path}`, t.alex)).ok).toBe(true);
    const v = await ticket1(t);
    expect(v.waits).toBe("person");
    expect(
      (await thread(t, t.alex, v.thread_id)).some((s) => s.includes("No independent reviewer")),
    ).toBe(true);
    expect((await ok(claim(t, rev, "lost", list))).run).toBeNull();
  });
}

const BASE_CONFLICT = "The candidate conflicts with the current base.";

/** site#1 accepted (fixed once first, with `diff` as its conflict evidence, when given): the Queue's claimed entry. */
async function claimed(t: Team, diff?: string | null): Promise<[string, Json]> {
  const [list, builder] = await reviewSetup(t);
  await build(t, builder, list, "build", "end");
  if (diff !== undefined) {
    await ok(go(t, t.alex, 1, "ready"));
    const fix = await ok(claim(t, builder, "fix", list));
    const result = endBody(fix.run as Json, "fix-end", 0);
    (result.result as Json).conflicts = [{ base: "a".repeat(40), paths: ["NOTES.md"], diff }];
    await ok(post(t, builder, finish(fix), result));
  }
  await ok(go(t, t.alex, 1, "accepted"));
  const lander = await queueDevice(t, "lander", 5);
  return [lander, (await ok(take(t, lander, "one"))).entry as Json];
}

for (const [name, diff] of [
  ["an ordinary candidate", undefined],
  ["a candidate whose conflict evidence is unavailable", null],
] as const) {
  test(`a base conflict of ${name} goes back to Ready for a rebase Run with the reason`, async () => {
    const t = await team();
    const [lander, q] = await claimed(t, diff);
    const before = Number((await ticket1(t)).fix_round);
    const v = await ok(step(t, lander, q, "red", { action: "red", why: BASE_CONFLICT }));
    expect(v.state).toBe("ready");
    const tk = await ticket1(t);
    expect([tk.state, tk.waits, tk.fix_round, tk.purpose]).toEqual(["ready", null, before, "fix"]);
    expect(String(tk.note)).toContain("The base moved and the candidate conflicts with it.");
    expect(String(tk.note)).toContain("A rebase Run was started");
  });
}

test("a candidate the Queue's check refused keeps the failed check's output for the card", async () => {
  const t = await team();
  const [lander, q] = await claimed(t);
  const tail = [
    ...Array.from({ length: 60 }, (_, i) => `line ${i + 1}`),
    "export GITHUB_TOKEN=ghp_abcSECRET && run",
  ].join("\n");
  const checks = [
    { argv: ["bun", "test"], exit: 1, secs: 2, tail },
    { argv: ["bun", "lint"], exit: 0, secs: 1, tail: "fine" },
  ];
  const why = "A candidate check did not pass. line 60";
  await ok(step(t, lander, q, "red", { action: "red", why, checks }));
  const refusal = (await ticket1(t)).queue_refusal as Json;
  const failed = refusal.failed_checks as Json[];
  // Only the check that did not pass, the last 40 lines of it, the cut marked, the secret masked.
  expect(failed).toHaveLength(1);
  const f = failed[0] as Json;
  expect([f.argv, f.exit, f.truncated, f.lines_cut]).toEqual([["bun", "test"], 1, true, 21]);
  const output = f.output as string[];
  expect(output).toHaveLength(40);
  expect(output.at(-1)).toBe("export GITHUB_TOKEN=*** && run");
  expect(JSON.stringify(refusal)).not.toContain("SECRET");
});

test("the raw check output in a run's facts is masked like the failed-check summary", async () => {
  const t = await team();
  const [list, builder] = await reviewSetup(t);
  const claimed = await ok(claim(t, builder, "secret-tail", list));
  const body = endBody(claimed.run as Json, "secret-end", 1);
  const check = ((body.result as Json).checks as Json[])[0] as Json;
  Object.assign(check, { tail: "boom\nexport GITHUB_TOKEN=ghp_abcSECRET && run" });
  const id = String((claimed.run as Json).id);
  const ended = await ok(post(t, builder, `/runs/${id}/end`, body));
  const run = ended.run as Json;
  const raw = (((run.facts as Json).checks as Json[])[0] as Json).tail as string;
  expect(raw).toContain("GITHUB_TOKEN=***");
  expect(JSON.stringify(run)).not.toContain("SECRET");
  const card = await ticket1(t);
  expect(JSON.stringify(card)).not.toContain("SECRET");
});

test("output the Queue had to cut is marked on the card", async () => {
  const t = await team();
  const [lander, q] = await claimed(t);
  const tail = `${"a".repeat(20 * 1024)}\nlast line`;
  const checks = [{ argv: ["bun", "test"], exit: 1, secs: 2, tail }];
  await ok(
    step(t, lander, q, "red", { action: "red", why: "A candidate check did not pass.", checks }),
  );
  const refusal = (await ticket1(t)).queue_refusal as Json;
  const f = (refusal.failed_checks as Json[])[0] as Json;
  expect([f.truncated, f.tail_cut]).toEqual([true, true]);
  expect((f.output as string[]).at(-1)).toBe("last line");
});

test("a candidate the Queue refused for a conflict names the files and the base", async () => {
  const t = await team();
  const [lander, q] = await claimed(t);
  const base = "c".repeat(40);
  const conflicts = [{ base, paths: ["NOTES.md", "src/a.ts"], diff: null }];
  await ok(step(t, lander, q, "red", { action: "red", why: BASE_CONFLICT, conflicts }));
  const refusal = (await ticket1(t)).queue_refusal as Json;
  expect(refusal.conflict).toEqual([{ base, files: ["NOTES.md", "src/a.ts"] }]);
  expect(refusal.failed_checks).toEqual([]);
});

test("a base conflict at the fix round limit still gets a rebase Run, which uses no round", async () => {
  const t = await team();
  const set = await ok(send(t, "PUT", t.alex, "/fix-rounds", { max_fix_rounds: 1 }));
  expect(set.max_fix_rounds).toBe(1);
  const [lander, q] = await claimed(t, "-hitmeup");
  expect((await ticket1(t)).fix_round).toBe(1);
  const v = await ok(step(t, lander, q, "red", { action: "red", why: BASE_CONFLICT }));
  expect(v.state).toBe("ready");
  const tk = await ticket1(t);
  expect([tk.state, tk.waits, tk.fix_round]).toEqual(["ready", null, 1]);
});
