/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A's coordinator answers B's question: a question of B's planner in the open
// ask thread starts one coordinator job in A (none while one is there for it);
// its hand-off has the question, the Ticket, A's Request and the thread; its
// reply (a canned one here) goes into the thread and reaches B, and so does a
// person's reply, which also ends the wait of the job.

import { expect, test } from "bun:test";
import { RULES_KEY_MAX, RULES_KEYS_MAX, RULES_MISSING_MAX } from "@hitmeup/proto";
import { read } from "@hitmeup/store/src/conn.ts";
import { getProjectDb } from "../src/projects.ts";
import { count, get, inboxCode, passes, post, said, sendAsk, T1 } from "./ask-fed.ts";
import { agentsOfB, device, onePair, shapeClaim } from "./ask-one.ts";
import { tokenOf } from "./runs.ts";
import { report } from "./shape.ts";
import { type Json, ok } from "./team.ts";

const Q1 = [{ text: "Which API version?", options: ["v1", "v2"], recommended: 2 }];
const Q1_TEXT = "1. Which API version?\n   a) v1\n   b) v2 (recommended)";
const JOBS = "SELECT count(*) AS n FROM work_ask_jobs";

/** B's planner ends its Shape Run of the Request with the questions `qs`. */
async function ask(b: Parameters<typeof shapeClaim>[0], planner: string, list: unknown, k: string) {
  const run = await shapeClaim(b, planner, k, list);
  const r = run.run as Json;
  await ok(
    post(b, planner, `/shape-runs/${String(r.id)}/end`, {
      ...report({ kind: "questions", questions: Q1 }),
      key: `end-${k}`,
      fence: r.fence,
    }),
  );
}

test("B's question starts one job in A; the coordinator's reply reaches B", async () => {
  const { a, b } = await onePair();
  const coordinator = await tokenOf(a, await device(a, "coord", ["coordinator"], 31));
  await sendAsk(a, b, "k1");
  await passes([a, b]);
  const code = await inboxCode(b);
  const { planner, list } = await agentsOfB(b);
  // Nothing to answer before B asks.
  expect(count(a, JOBS)).toBe(0);
  const none = await ok(post(a, coordinator, "/ask-jobs/claim", {}));
  expect(none.job).toBeNull();

  await ask(b, planner, list, "plan");
  await passes([a, b]);
  // c1: exactly one job for the question, however often the passes ran.
  await passes([a, b]);
  expect(count(a, JOBS)).toBe(1);

  // c2: the hand-off has the question, the Ticket, A's Request and the thread.
  const h = await ok(post(a, coordinator, "/ask-jobs/claim", {}));
  expect((h.question as Json).text).toBe(Q1_TEXT);
  expect((h.question as Json).author_project).toBe("shopb");
  expect((h.ticket as Json).name).toBe("site#1");
  expect(((h.request as Json).code as string).length).toBeGreaterThan(0);
  expect((h.thread as Json[]).map((m) => m.text)).toEqual([Q1_TEXT]);
  // A has no rules: the hand-off has no rules block.
  expect(h.rules).toBeUndefined();
  const job = h.job as Json;
  // While it runs, no second job is handed out for the question.
  expect((await ok(post(a, coordinator, "/ask-jobs/claim", {}))).job).toBeNull();
  expect(count(a, JOBS)).toBe(1);

  // c3: the canned reply is a message of A in the thread, and B gets it.
  const end = await ok(
    post(a, coordinator, "/ask-jobs/end", {
      link: job.link,
      ask: job.ask,
      message: job.message,
      fence: job.fence,
      reply: "v2, and drop the old route.",
    }),
  );
  expect(end.status).toBe("done");
  expect(said(await get(a, a.alex, `${T1}/ask/thread`)).map((m) => (m as unknown[])[0])).toEqual([
    Q1_TEXT,
    "v2, and drop the old route.",
  ]);
  await passes([a, b]);
  const seenB = said(await get(b, b.alex, `/requests/${code}/thread`));
  expect(seenB.map((m) => [(m as unknown[])[0], (m as unknown[])[2]])).toEqual([
    [Q1_TEXT, "shopb"],
    ["v2, and drop the old route.", "shop"],
  ]);
  const back = await get(b, b.alex, `/requests/${code}`);
  expect((back.shape as Json).status).toBe("ready");
  // The same end again changes nothing.
  const again = await ok(
    post(a, coordinator, "/ask-jobs/end", {
      link: job.link,
      ask: job.ask,
      message: job.message,
      fence: job.fence,
      reply: "v2, and drop the old route.",
    }),
  );
  expect(again.status).toBe("done");
  expect(((await get(a, a.alex, `${T1}/ask/thread`)).messages as Json[]).length).toBe(2);
  a.srv.stop();
});

test("a person's reply takes the same path and ends the wait of the job", async () => {
  const { a, b } = await onePair();
  const coordinator = await tokenOf(a, await device(a, "coord", ["coordinator"], 31));
  await sendAsk(a, b, "k1");
  await passes([a, b]);
  const code = await inboxCode(b);
  const { planner, list } = await agentsOfB(b);
  await ask(b, planner, list, "plan");
  await passes([a, b]);
  const h = await ok(post(a, coordinator, "/ask-jobs/claim", {}));
  const job = h.job as Json;

  await ok(post(a, a.alex, `${T1}/ask/thread`, { body: "v2 please." }));
  await passes([a, b]);
  const seenB = said(await get(b, b.alex, `/requests/${code}/thread`));
  expect(seenB.map((m) => (m as unknown[])[0])).toEqual([Q1_TEXT, "v2 please."]);
  expect(((await get(b, b.alex, `/requests/${code}`)).shape as Json).status).toBe("ready");

  // The coordinator's late reply is refused, and nothing is posted twice.
  const late = await post(a, coordinator, "/ask-jobs/end", {
    link: job.link,
    ask: job.ask,
    message: job.message,
    fence: job.fence,
    reply: "v1.",
  });
  expect(late.status).toBe(404);
  expect(((await get(a, a.alex, `${T1}/ask/thread`)).messages as Json[]).length).toBe(2);
  expect((await ok(post(a, coordinator, "/ask-jobs/claim", {}))).job).toBeNull();

  // A failed job is kept and handed out no more.
  await ask(b, planner, list, "plan2");
  await passes([a, b]);
  const h2 = await ok(post(a, coordinator, "/ask-jobs/claim", {}));
  const j2 = h2.job as Json;
  expect(j2.message).not.toBe(job.message);
  const failed = await ok(
    post(a, coordinator, "/ask-jobs/end", {
      link: j2.link,
      ask: j2.ask,
      message: j2.message,
      fence: j2.fence,
      failed: "no agent",
    }),
  );
  expect(failed.status).toBe("failed");
  expect((await ok(post(a, coordinator, "/ask-jobs/claim", {}))).job).toBeNull();
  a.srv.stop();
});

test("a human message of B is not a question: it starts no job", async () => {
  const { a, b } = await onePair();
  const coordinator = await tokenOf(a, await device(a, "coord", ["coordinator"], 31));
  await sendAsk(a, b, "k1");
  await passes([a, b]);
  const code = await inboxCode(b);
  await ok(post(b, b.alex, `/requests/${code}/thread`, { body: "FYI, we start on it Monday." }));
  await passes([a, b]);
  await passes([a, b]);
  expect(said(await get(a, a.alex, `${T1}/ask/thread`)).map((m) => (m as unknown[])[0])).toEqual([
    "FYI, we start on it Monday.",
  ]);
  expect(count(a, JOBS)).toBe(0);
  expect((await ok(post(a, coordinator, "/ask-jobs/claim", {}))).job).toBeNull();
  a.srv.stop();
});

test("the end keeps every missing entry key with a reason in its own field, reply or failure", async () => {
  const keys = Array.from({ length: RULES_KEYS_MAX }, (_, i) =>
    `long-${String(i).padStart(2, "0")}-`.padEnd(RULES_KEY_MAX, "a"),
  );
  const note =
    `Knowledge-base entries named by the project's rules that are missing from this Run:\n${keys
      .map((k) => `- ${k}: ${"y".repeat(300)}\n`)
      .join("")}`.trimEnd();
  const { a, b } = await onePair();
  const coordinator = await tokenOf(a, await device(a, "coord", ["coordinator"], 31));
  await sendAsk(a, b, "k1");
  await passes([a, b]);
  const { planner, list } = await agentsOfB(b);
  const stored = (j: Json) =>
    read(getProjectDb(a.srv.state.projects, a.pid), (c) =>
      c
        .query<{ rules_missing: string | null; note: string | null }, [string]>(
          "SELECT rules_missing, note FROM work_ask_jobs WHERE message_id=?1",
        )
        .get(String(j.message)),
    );
  // A reply: the field holds the whole note.
  await ask(b, planner, list, "plan");
  await passes([a, b]);
  const j2 = (await ok(post(a, coordinator, "/ask-jobs/claim", {}))).job as Json;
  await ok(
    post(a, coordinator, "/ask-jobs/end", {
      link: j2.link,
      ask: j2.ask,
      message: j2.message,
      fence: j2.fence,
      reply: "v2.",
      rules_missing: note,
    }),
  );
  const kept = stored(j2)?.rules_missing ?? "";
  expect(kept).toBe(note);
  for (const k of keys) expect(kept).toMatch(new RegExp(`- ${k}: y+`));
  // A failure: its reason is cut at 300 characters; the field still holds the whole note.
  await passes([a, b]);
  await ask(b, planner, list, "plan2");
  await passes([a, b]);
  const j1 = (await ok(post(a, coordinator, "/ask-jobs/claim", {}))).job as Json;
  await ok(
    post(a, coordinator, "/ask-jobs/end", {
      link: j1.link,
      ask: j1.ask,
      message: j1.message,
      fence: j1.fence,
      failed: "no agent",
      rules_missing: note,
    }),
  );
  expect(stored(j1)?.rules_missing).toBe(note);
  expect(stored(j1)?.note).toBe("no agent");
  // A note over the limit is refused, not cut.
  const over = await post(a, coordinator, "/ask-jobs/end", {
    link: j2.link,
    ask: j2.ask,
    message: j2.message,
    fence: j2.fence,
    reply: "v2.",
    rules_missing: "x".repeat(RULES_MISSING_MAX + 1),
  });
  expect(over.status).toBeGreaterThanOrEqual(400);
  expect(over.status).toBeLessThan(500);
  expect(await over.text()).toContain(
    `The note on missing knowledge-base entries is up to ${RULES_MISSING_MAX} characters.`,
  );
  a.srv.stop();
});

test("a coordinator renews its claim; a stale or foreign renew is refused", async () => {
  const { a, b } = await onePair();
  const coordinator = await tokenOf(a, await device(a, "coord", ["coordinator"], 31));
  await sendAsk(a, b, "k1");
  await passes([a, b]);
  const { planner, list } = await agentsOfB(b);
  await ask(b, planner, list, "plan");
  await passes([a, b]);
  const job = (await ok(post(a, coordinator, "/ask-jobs/claim", {}))).job as Json;
  const key = { link: job.link, ask: job.ask, message: job.message };

  const held = await ok(post(a, coordinator, "/ask-jobs/renew", { ...key, fence: job.fence }));
  expect(held.lease_until as number).toBeGreaterThan(0);
  const stale = await post(a, coordinator, "/ask-jobs/renew", {
    ...key,
    fence: (job.fence as number) + 1,
  });
  expect(stale.status).toBe(404);

  // Once the person answered, the job is cancelled and cannot be renewed.
  await ok(post(a, a.alex, `${T1}/ask/thread`, { body: "v2 please." }));
  const late = await post(a, coordinator, "/ask-jobs/renew", { ...key, fence: job.fence });
  expect(late.status).toBe(404);
  a.srv.stop();
});

test("only a coordinator takes jobs", async () => {
  const { a } = await onePair();
  const builder = await tokenOf(a, await device(a, "plain", ["builder"], 32));
  const r = await post(a, builder, "/ask-jobs/claim", {});
  expect(r.status).toBe(403);
  a.srv.stop();
});
