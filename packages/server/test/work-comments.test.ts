/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Comments on a draft or a build (hitmeup-server
// tests/work_queue/shape_comments.rs, comment_bounds.rs and
// manual_comments.rs).

import { expect, test } from "bun:test";
import { CRITERION_MAX } from "@hitmeup/proto";
import { get, post, reqMove, send, site } from "./board.ts";
import { allowed, claim, endBody, ready, runner, webProfile } from "./runs.ts";
import { ask, comment, coordinator, draft, finish, keyed, report } from "./shape.ts";
import { type Json, ok, team } from "./team.ts";

const RET = "/requests/site/comment-return";
const crab = (n: number) => "🦀".repeat(n);
const bytes = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;
const resultOf = (d: Json) => (d.shape as Json).result as Json;

async function drafted() {
  const t = await team();
  await site(t);
  const list = allowed(await webProfile(t));
  const c = await coordinator(t, "planner", 5);
  return { t, list, c };
}

test("two comments follow a changed plan and keep a thread", async () => {
  const { t, list, c } = await drafted();
  await ok(finish(t, c, await ok(ask(t, c, "start", list)), "draft", draft()));
  let r = await get(t, t.alex, "/requests/site");
  const b = {
    if_rev: r.rev,
    comments: [
      comment("spec", "Write the landing page.", "State who uses it."),
      comment("plan.1.title", "Make it", "Name the change."),
    ],
  };
  expect((await keyed(t, t.dave, RET, "deny", b)).ok).toBe(false);
  const first = await ok(keyed(t, t.alex, RET, "return", b));
  expect(await ok(keyed(t, t.alex, RET, "return", b))).toEqual(first);
  expect((await keyed(t, t.alex, RET, "new-key", b)).status).toBe(409);
  const h = await ok(ask(t, c, "questions", list));
  const input = h.comments as Json[];
  expect(input.length).toBe(2);
  expect([((input[0] as Json).range as Json).start, (input[0] as Json).detached]).toEqual([
    0,
    false,
  ]);
  const q = report({
    kind: "questions",
    questions: [{ text: "Use plain text?", options: ["Yes", "No"], recommended: 1 }],
  });
  await ok(finish(t, c, h, "ask", q));
  r = await get(t, t.alex, "/requests/site");
  await ok(
    post(t, t.alex, "/requests/site/answer", { round: 1, recommended: true, if_rev: r.rev }),
  );
  const again = await ok(ask(t, c, "revised", list));
  expect(again.comments).toEqual(h.comments);
  const revised = draft();
  resultOf(revised).spec = "People use the landing page.";
  ((resultOf(revised).tickets as Json[])[0] as Json).title = "Build the landing page";
  expect((await finish(t, c, again, "omitted", revised)).ok).toBe(false);
  revised.comment_answers = input.map((th) => ({
    id: th.id,
    disposition: "done",
    reason: "Clarified the request.",
    replacement: {
      target: th.target,
      quote: th.target === "spec" ? "People use the landing page." : "Build the landing page",
    },
  }));
  const saved = await ok(finish(t, c, again, "finished", revised));
  expect(await ok(finish(t, c, again, "finished", revised))).toEqual(saved);
  r = await get(t, t.alex, "/requests/site");
  const threads = r.comments as Json[];
  expect(threads.filter((v) => v.anchor !== null && typeof v.anchor === "object").length).toBe(2);
  for (const th of threads) {
    expect((th.messages as Json[]).length).toBe(2);
    expect(th.last_disposition).toBe("done");
  }
  const id = (threads[0] as Json).id;
  await ok(
    keyed(t, t.alex, RET, "follow", {
      if_rev: r.rev,
      comments: [{ thread_id: id, body: "Leave this open for me." }],
    }),
  );
  const f = await ok(ask(t, c, "follow", list));
  expect(((f.comments as Json[])[0] as Json).id).toBe(id);
  const result: Json = {
    ...draft(),
    comment_answers: [{ id, disposition: "not_done", reason: "A person must choose." }],
  };
  await ok(finish(t, c, f, "needs-person", result));
  r = await get(t, t.alex, "/requests/site");
  expect(r.comment_blocked).toBe(true);
  expect((await reqMove(t, t.alex, "site", "building")).ok).toBe(false);
  await ok(
    keyed(t, t.alex, `/requests/site/comments/${String(id)}/settle`, "settled", { if_rev: r.rev }),
  );
  expect((await get(t, t.alex, "/requests/site")).comment_blocked).toBe(false);
  await ok(reqMove(t, t.alex, "site", "building"));
});

for (const exit of [0, 1]) {
  test(`a fix answers a criterion and a build report on its own fence (exit ${exit})`, async () => {
    const t = await team();
    const list = allowed(await ready(t));
    const [builder] = await runner(t, "builder", 2);
    const h = await ok(claim(t, builder, "first", list));
    const endPath = (x: Json) => `/runs/${String((x.run as Json).id)}/end`;
    await ok(
      post(t, builder, endPath(h), {
        ...endBody(h.run as Json, "posted", 0),
        report: "The page opens.",
      }),
    );
    const path = "/requests/site/tickets/1";
    const tk = await get(t, t.alex, path);
    expect((tk.comment_fields as Json).report).toBe("The page opens.");
    const body = {
      if_rev: tk.rev,
      comments: [
        comment("report", "The page opens.", "Say how."),
        comment("criterion.c1", "it opens", "Check the case."),
      ],
    };
    await ok(keyed(t, t.alex, `${path}/comment-return`, "fix", body));
    const fix = await ok(claim(t, builder, "fix", list));
    expect((fix.comments as Json[]).length).toBe(2);
    const b: Json = {
      ...endBody(fix.run as Json, "answer", exit),
      report: "The browser opened the page.",
    };
    expect((await post(t, builder, endPath(fix), b)).ok).toBe(false);
    b.comment_answers = (fix.comments as Json[]).map((x) =>
      x.target === "report"
        ? {
            id: x.id,
            disposition: "done",
            reason: "Added proof.",
            replacement: { target: "report", quote: "The browser opened the page." },
          }
        : { id: x.id, disposition: "not_done", reason: "Needs a person." },
    );
    const ended = await ok(post(t, builder, endPath(fix), b));
    expect(ended.ticket_state).toBe("review");
    expect(await ok(post(t, builder, endPath(fix), b))).toEqual(ended);
    const run = await get(t, builder, `/runs/${String((fix.run as Json).id)}`);
    expect([run.state, run.why]).toEqual(["done", null]);
    const result = await get(t, t.alex, path);
    expect([result.comment_blocked, result.waits, (result.actions as Json).accept]).toEqual([
      true,
      "person",
      false,
    ]);
    const anchored = (result.comments as Json[]).filter(
      (x) => x.anchor !== null && typeof x.anchor === "object",
    ).length;
    expect(anchored).toBe(exit === 0 ? 1 : 0);
    await ok(
      keyed(t, t.alex, `${path}/comment-return`, "retry-not-done", {
        if_rev: result.rev,
        note: "Try again.",
        comments: [],
      }),
    );
    const retry = await ok(claim(t, builder, "retry-not-done", list));
    const only = (retry.comments as Json[])[0] as Json;
    expect((retry.comments as Json[]).length).toBe(1);
    expect([only.detached, only.range]).toEqual([true, null]);
  });
}

test("comments accept rendered ranges and full Unicode answers on repeated returns", async () => {
  const { t, list, c } = await drafted();
  const h = await ok(ask(t, c, "initial", list));
  const long = crab(2001);
  const initial = draft();
  resultOf(initial).spec = `Lead.\n${long}`;
  await ok(finish(t, c, h, "draft", initial));
  const r = await get(t, t.alex, "/requests/site");
  const comments: Json[] = Array.from({ length: 31 }, () => ({
    body: crab(2000),
    anchor: { target: "spec", quote: long, range: { start: 6, end: 2007 } },
  }));
  comments.push({
    body: "Explain the spacing.",
    anchor: { target: "spec", quote: "\n", range: { start: 5, end: 6 } },
  });
  await ok(keyed(t, t.alex, RET, "return", { if_rev: r.rev, comments }));
  for (const n of [0, 1, 2]) {
    const x = await ok(ask(t, c, `answer-${n}`, list));
    const threads = x.comments as Json[];
    expect(threads.length).toBe(32);
    expect(threads.some((v) => (v.original_range as Json | null)?.start === 6)).toBe(true);
    for (const th of threads) expect(JSON.stringify(th.history).length).toBeLessThanOrEqual(12_032);
    const answered: Json = {
      ...initial,
      comment_answers: threads.map((v) => ({
        id: v.id,
        disposition: "not_done",
        reason: crab(2000),
      })),
    };
    await ok(finish(t, c, x, "answered", answered));
    if (n < 2) {
      const now = await get(t, t.alex, "/requests/site");
      await ok(
        keyed(t, t.alex, RET, `retry-${n}`, { if_rev: now.rev, note: "Try again.", comments: [] }),
      );
    }
  }
});

test("comments settled before a manual retry do not make an empty pending batch", async () => {
  const { t, list, c } = await drafted();
  await ok(finish(t, c, await ok(ask(t, c, "initial", list)), "draft", draft()));
  let r = await get(t, t.alex, "/requests/site");
  await ok(
    keyed(t, t.alex, RET, "return", {
      if_rev: r.rev,
      comments: [comment("spec", "Write the landing page.", "Name the reader.")],
    }),
  );
  for (const n of [0, 1, 2]) {
    const h = await ok(ask(t, c, `bad-${n}`, list));
    const bad = draft();
    const tk = (resultOf(bad).tickets as Json[])[0] as Json;
    if (n === 1) tk.criteria = ["x".repeat(CRITERION_MAX + 1)];
    else tk.profile = "unknown";
    bad.comment_answers = [
      { id: ((h.comments as Json[])[0] as Json).id, disposition: "done", reason: "Proposed." },
    ];
    await ok(finish(t, c, h, "bad", bad));
  }
  r = await get(t, t.alex, "/requests/site");
  const id = ((r.comments as Json[])[0] as Json).id;
  await ok(
    keyed(t, t.alex, `/requests/site/comments/${String(id)}/settle`, "settle", { if_rev: r.rev }),
  );
  r = await get(t, t.alex, "/requests/site");
  const returned = await ok(
    keyed(t, t.alex, RET, "retry", { if_rev: r.rev, note: "Try again.", comments: [] }),
  );
  expect(returned.return_id ?? null).toBeNull();
  expect((await get(t, t.alex, "/requests/site")).comment_pending).toBe(false);
  const h = await ok(ask(t, c, "retry", list));
  expect(h.comments).toEqual([]);
  await ok(finish(t, c, h, "done", draft()));
});

test("full-size fix answers fit the run end body budget", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [builder] = await runner(t, "builder", 2);
  const h = await ok(claim(t, builder, "initial", list));
  const endPath = (x: Json) => `/runs/${String((x.run as Json).id)}/end`;
  await ok(
    post(t, builder, endPath(h), {
      ...endBody(h.run as Json, "initial", 0),
      report: "The page opens.",
    }),
  );
  const path = "/requests/site/tickets/1";
  const r = await get(t, t.alex, path);
  const comments = Array.from({ length: 32 }, () =>
    comment("report", "The page opens.", "Say how."),
  );
  await ok(keyed(t, t.alex, `${path}/comment-return`, "fix", { if_rev: r.rev, comments }));
  const fix = await ok(claim(t, builder, "fix", list));
  const b: Json = {
    ...endBody(fix.run as Json, "fix", 0),
    comment_answers: (fix.comments as Json[]).map((v) => ({
      id: v.id,
      disposition: "not_done",
      reason: crab(2000),
    })),
  };
  expect(bytes(b)).toBeGreaterThan(240 * 1024);
  await ok(post(t, builder, endPath(fix), b));
  expect((await get(t, t.alex, path)).comment_pending).toBe(false);
});

for (const retry of [false, true]) {
  test(`manual comments recover ${retry ? "by a retry" : "by hand"} without losing the conversation`, async () => {
    const { t, list, c } = await drafted();
    await ok(finish(t, c, await ok(ask(t, c, "initial", list)), "draft", draft()));
    const path = "/requests/site";
    const retire = "/requests/site/comment-retire";
    let r = await get(t, t.alex, path);
    const quote = "Write the landing page.";
    const comments = ["Name the reader.", "Explain the goal."].map((body) => ({
      anchor: { target: "spec", quote, range: { start: 0, end: quote.length } },
      body,
    }));
    await ok(keyed(t, t.alex, RET, "return", { if_rev: r.rev, comments }));
    r = await get(t, t.alex, path);
    const threads = r.comments as Json[];
    const settle = (i: number) => `${path}/comments/${String((threads[i] as Json).id)}/settle`;
    for (const n of [0, 1, 2]) {
      const h = await ok(ask(t, c, `fail-${n}`, list));
      if (n > 0)
        expect(String((h.shape as Json).previous_refusal)).toContain(
          "Plan Ticket 1 profile 'unknown'",
        );
      const now = await get(t, t.alex, path);
      expect(now.comment_can_settle).toBe(false);
      expect((await keyed(t, t.alex, settle(0), "early", { if_rev: now.rev })).ok).toBe(false);
      expect((await keyed(t, t.alex, retire, "early-retire", { if_rev: now.rev })).ok).toBe(false);
      const bad = draft();
      ((resultOf(bad).tickets as Json[])[0] as Json).profile = "unknown";
      bad.comment_answers = (h.comments as Json[]).map((v) => ({
        id: v.id,
        disposition: "done",
        reason: "Proposed change.",
      }));
      await ok(finish(t, c, h, "bad", bad));
    }
    r = await get(t, t.alex, path);
    expect([
      (r.shape as Json).status,
      r.comment_pending,
      r.comment_can_settle,
      r.comment_can_return,
    ]).toEqual(["manual", true, true, true]);
    expect((await keyed(t, t.dave, settle(0), "forbidden", { if_rev: r.rev })).ok).toBe(false);
    expect((await keyed(t, t.dave, retire, "forbidden", { if_rev: r.rev })).ok).toBe(false);
    expect((await keyed(t, t.alex, retire, "unresolved", { if_rev: r.rev })).ok).toBe(false);
    expect((await reqMove(t, t.alex, "site", "building")).ok).toBe(false);
    const saved = await ok(keyed(t, t.alex, settle(0), "settle-one", { if_rev: r.rev }));
    expect(saved.rev).toBe(Number(r.rev) + 1);
    expect(await ok(keyed(t, t.alex, settle(0), "settle-one", { if_rev: r.rev }))).toEqual(saved);
    expect((await keyed(t, t.alex, settle(1), "stale", { if_rev: r.rev })).status).toBe(409);
    r = await get(t, t.alex, path);
    expect(r.comment_pending).toBe(true);
    if (retry) {
      const body = { if_rev: r.rev, note: "Try the remaining thread.", comments: [] };
      const s1 = await ok(keyed(t, t.alex, RET, "retry", body));
      expect(await ok(keyed(t, t.alex, RET, "retry", body))).toEqual(s1);
      const next = await get(t, t.alex, path);
      expect([next.rev, (next.shape as Json).failed]).toEqual([s1.rev, 0]);
      const h = await ok(ask(t, c, "retry", list));
      const only = (h.comments as Json[])[0] as Json;
      expect((h.comments as Json[]).length).toBe(1);
      expect([only.id, only.history]).toEqual([
        (threads[1] as Json).id,
        (threads[1] as Json).messages,
      ]);
      const result: Json = {
        ...draft(),
        comment_answers: [
          {
            id: (threads[1] as Json).id,
            disposition: "done",
            reason: "Clarified.",
            replacement: { target: "spec", quote },
          },
        ],
      };
      await ok(finish(t, c, h, "recovered", result));
      expect((await get(t, t.alex, path)).comment_pending).toBe(false);
      await ok(reqMove(t, t.alex, "site", "building"));
    } else {
      await ok(keyed(t, t.alex, settle(1), "settle-two", { if_rev: r.rev }));
      r = await get(t, t.alex, path);
      expect(r.comment_can_retire).toBe(true);
      const s1 = await ok(keyed(t, t.alex, retire, "retire", { if_rev: r.rev }));
      expect(await ok(keyed(t, t.alex, retire, "retire", { if_rev: r.rev }))).toEqual(s1);
      r = await get(t, t.alex, path);
      expect(r.comment_pending).toBe(false);
      await ok(
        send(t, "PUT", t.alex, "/requests/site/spec", { if_rev: r.rev, spec: "Manual spec." }),
      );
      await ok(reqMove(t, t.alex, "site", "building"));
      expect((await get(t, t.alex, path)).tickets).toEqual([]);
    }
  });
}
