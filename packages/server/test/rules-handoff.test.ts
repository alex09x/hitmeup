/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The rules of the project in the hand-off of every role: a build, a fix, a
// review, a Shape Run, a Queue entry and a coordinator job carry the same
// block (revision, text, KYB keys) when the project has rules, none when it
// has none, and a change between two claims shows in the next claim.

import { expect, test } from "bun:test";
import { passes, post as postAt, sendAsk } from "./ask-fed.ts";
import { agentsOfB, device, onePair, shapeClaim } from "./ask-one.ts";
import { go, send, site, thread } from "./board.ts";
import { accepted, queueDevice, take } from "./queue.ts";
import { build, reviewSetup } from "./review.ts";
import { allowed, claim, ready, runner, tokenOf, webProfile } from "./runs.ts";
import { ask, coordinator, draft, finish, report } from "./shape.ts";
import { type Json, ok, type Team, team } from "./team.ts";

const FIRST = { base: 0, text: "Run bun test.", keys: ["prod-code-release-runbook"] };
const SECOND = { base: 1, text: "Run bun test, then bun run check.", keys: ["kyb-a", "kyb-b"] };

/** Save `body` as the rules of `t`'s project, as alex. */
const save = (t: Team, body: Json) => ok(send(t, "PUT", t.alex, "/rules", body));

/** The block a hand-off carries for `body`, saved as revision `revision`. */
const block = (body: Json, revision: number) => ({ revision, text: body.text, keys: body.keys });

test("build, review and fix carry the rules; a change between claims shows in the next one", async () => {
  const t = await team();
  const [list, builder, reviewer] = await reviewSetup(t);
  await save(t, FIRST);
  const b = await build(t, builder, list, "build", "end");
  expect((b.run as Json).purpose).toBe("build");
  expect(b.rules).toEqual(block(FIRST, 1));

  // c3: the rules change after the build; the review claimed next has the new revision.
  await save(t, SECOND);
  const r = await ok(claim(t, reviewer, "review", list));
  expect((r.run as Json).purpose).toBe("review");
  expect(r.rules).toEqual(block(SECOND, 2));
});

test("a fix carries the rules of the moment it is claimed", async () => {
  const t = await team();
  const [list, builder] = await reviewSetup(t);
  const b = await build(t, builder, list, "build", "end");
  expect(b.rules).toBeUndefined();
  await ok(go(t, t.alex, 1, "ready"));
  await save(t, FIRST);
  const f = await ok(claim(t, builder, "fix", list));
  expect((f.run as Json).purpose).toBe("fix");
  expect(f.rules).toEqual(block(FIRST, 1));
});

test("a project without rules, or with empty rules, hands no block to a build", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  const h = await ok(claim(t, b, "one", list));
  expect(h.rules).toBeUndefined();
  expect("rules" in h).toBe(false);
  // Rules saved with no text and no keys are no rules either; the replay of the claim says so too.
  await save(t, { base: 0, text: "", keys: [] });
  expect((await ok(claim(t, b, "one", list))).rules).toBeUndefined();
});

test("a Shape Run carries the rules, and none before there are any", async () => {
  const t = await team();
  await site(t);
  const list = allowed(await webProfile(t));
  const c = await coordinator(t, "planner", 1);
  const none = await ok(ask(t, c, "shape1", list));
  expect((none.run as Json).purpose).toBe("shape");
  expect(none.rules).toBeUndefined();
  // The claim again (a replay of the same Run) reads the rules as they are now.
  await save(t, FIRST);
  const q = await ok(ask(t, c, "shape1", list));
  expect((q.run as Json).id).toBe((none.run as Json).id);
  expect(q.rules).toEqual(block(FIRST, 1));
});

test("a Shape Run's end keeps the report that names a missing KYB entry and why", async () => {
  const t = await team();
  const r = await site(t);
  const list = allowed(await webProfile(t));
  const c = await coordinator(t, "planner", 1);
  await save(t, FIRST);
  const h = await ok(ask(t, c, "shape1", list));
  const said =
    "KYB entries named by the project's rules that are missing from this Run:\n- prod-code-release-runbook: kyb get exited with status 1: entry not found";
  const end = await ok(finish(t, c, h, "end1", { ...draft(), report: said }));
  expect(end.shape).toBe("draft");
  expect(end.report).toBe(said);
  const lines = await thread(t, t.alex, r.thread_id);
  const line = lines.find((b) => b.includes("Run report:"));
  expect(line).toContain("prod-code-release-runbook");
  expect(line).toContain("entry not found");
  // The same end again is answered as then, with its report.
  expect((await ok(finish(t, c, h, "end1", { ...draft(), report: said }))).report).toBe(said);
});

test("a Shape Run's end without a report is as before", async () => {
  const t = await team();
  await site(t);
  const list = allowed(await webProfile(t));
  const c = await coordinator(t, "planner", 1);
  const h = await ok(ask(t, c, "shape1", list));
  const end = await ok(finish(t, c, h, "end1", draft()));
  expect(end.shape).toBe("draft");
  expect("report" in end).toBe(false);
});

test("a Queue entry carries the rules, and none without them", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await accepted(t, 1, b, list);
  const lander = await queueDevice(t, "lander", 2);
  const none = (await ok(take(t, lander, "one"))).entry as Json;
  expect(none.name).toBe("site#1");
  expect(none.rules).toBeUndefined();
  await save(t, FIRST);
  await save(t, SECOND);
  // The same claim again (a lost answer) shows the newest revision.
  const q = (await ok(take(t, lander, "one"))).entry as Json;
  expect(q.id).toBe(none.id);
  expect(q.rules).toEqual(block(SECOND, 2));
});

test("a coordinator job carries the rules of the asking project", async () => {
  const { a, b } = await onePair();
  const coord = await tokenOf(a, await device(a, "coord", ["coordinator"], 31));
  await save(a, FIRST);
  await sendAsk(a, b, "k1");
  await passes([a, b]);
  const { planner, list } = await agentsOfB(b);
  const run = (await shapeClaim(b, planner, "plan", list)).run as Json;
  const questions = [{ text: "Which API version?", options: ["v1", "v2"], recommended: 2 }];
  await ok(
    postAt(b, planner, `/shape-runs/${String(run.id)}/end`, {
      ...report({ kind: "questions", questions }),
      key: "end-plan",
      fence: run.fence,
    }),
  );
  await passes([a, b]);
  const h = await ok(postAt(a, coord, "/ask-jobs/claim", {}));
  expect((h.job as Json).ask).toBeDefined();
  expect(h.rules).toEqual(block(FIRST, 1));
});
