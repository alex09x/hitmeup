/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Shaping over the API (hitmeup-server tests/work_queue/shape.rs,
// shape_attribution.rs and the shape case of replay_only.rs).

import { expect, test } from "bun:test";
import { write } from "@hitmeup/store/src/conn.ts";
import { workLog } from "@hitmeup/store/src/project/work.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, go, post, reqMove, send, site, thread } from "./board.ts";
import { accepted, intent, observed, queueDevice, step, take } from "./queue.ts";
import { allowed, claim, runner, webProfile } from "./runs.ts";
import { ask, coordinator, draft, finish, report } from "./shape.ts";
import { expectError } from "./support.ts";
import { type Json, ok, team } from "./team.ts";

test("questions and approval release planned work in dependency order", async () => {
  const t = await team();
  await site(t);
  const list = allowed(await webProfile(t));
  const c = await coordinator(t, "planner", 1);
  let q = await ok(ask(t, c, "shape1", list));
  expect((q.request as Json).code).toBe("site");
  expect(((await ok(ask(t, c, "shape1", list))).run as Json).id).toBe((q.run as Json).id);
  const questions = report({
    kind: "questions",
    questions: [
      { text: "Use a team page?", options: ["Yes", "No"], recommended: 1 },
      { text: "Use plain text?", options: ["Yes", "No"], recommended: 2 },
    ],
  });
  const first = await ok(finish(t, c, q, "questions", questions));
  expect(await ok(finish(t, c, q, "questions", questions))).toEqual(first);
  let r = await get(t, t.alex, "/requests/site");
  const words = await thread(t, t.alex, r.thread_id);
  expect(words.some((s) => s.includes("2b: No (recommended)"))).toBe(true);
  const w = await get(t, t.alex, "/waiting");
  const item = (w.items ?? [])[0] as Json;
  expect((item.shape as Json).round).toBe(1);
  expect(String((item.do as string[])[0])).toContain("--round 1");
  const answer = "/requests/site/answer";
  const partial = await post(t, t.alex, answer, { if_rev: r.rev, round: 1, choices: "1a" });
  expect(partial.status).toBe(400);
  expect(await partial.text()).toContain("questions 2");
  const answered = { if_rev: r.rev, round: 1, choices: "1a, 2b" };
  await ok(post(t, t.alex, answer, answered));
  await expectError(await post(t, t.alex, answer, answered), 409, "work.stale");
  q = await ok(ask(t, c, "shape2", list));
  expect((q.shape as Json).answers).toEqual([1, 2]);
  const replay = await ok(ask(t, c, "shape2", list));
  for (const f of ["request", "shape", "repo", "profiles"]) expect(replay[f]).toEqual(q[f]);
  const ended = await ok(finish(t, c, q, "draft", draft()));
  r = await get(t, t.alex, "/requests/site");
  expect((((r.shape as Json).plan as Json[])[1] as Json).blocked_by).toEqual([1]);
  expect(r.tickets).toEqual([]);
  expect(String(r.spec)).toContain("## Assumptions");
  expect(ended.rev).toBe(r.rev);
  await ok(reqMove(t, t.alex, "site", "building"));
  expect((await get(t, t.alex, "/requests/site/tickets/1")).state).toBe("ready");
  expect((await get(t, t.alex, "/requests/site/tickets/2")).state).toBe("backlog");
  const [b] = await runner(t, "builder", 2);
  await accepted(t, 1, b, list);
  const landing = await queueDevice(t, "lander", 3);
  const e = (await ok(take(t, landing, "land"))).entry as Json;
  await ok(step(t, landing, e, "intent", intent("a", "b", 0)));
  await ok(step(t, landing, e, "seen", observed("b", true)));
  expect((await get(t, t.alex, "/requests/site/tickets/2")).state).toBe("ready");
  expect(((await ok(claim(t, b, "next", list))).ticket as Json).name).toBe("site#2");
});

test("shape claims check role, mode and fence", async () => {
  const t = await team();
  await site(t);
  const list = allowed(await webProfile(t));
  const [builder] = await runner(t, "builder", 1);
  const pilot = await coordinator(t, "pilot", 2);
  expect((await ask(t, builder, "empty-poll", [])).status).toBe(403);
  expect((await ask(t, builder, "no", list)).status).toBe(403);
  expect((await ok(ask(t, pilot, "no-profile", []))).run).toBeNull();
  const a = await coordinator(t, "planner", 3);
  const b = await coordinator(t, "standby", 4);
  const wrong = [{ ...list[0], url: "/other.git" }];
  expect((await ok(ask(t, a, "wrong", wrong))).run).toBeNull();
  const [p, q] = await Promise.all([ok(ask(t, a, "one", list)), ok(ask(t, b, "two", list))]);
  let winner: string;
  let run: Json;
  if (p.run === null) [winner, run] = [b, q];
  else {
    expect(q.run).toBeNull();
    [winner, run] = [a, p];
  }
  const other = winner === a ? b : a;
  await expectError(await finish(t, other, run, "stolen", draft()), 410, "work.run_gone");
  await ok(reqMove(t, t.alex, "site", "cancelled"));
  await expectError(await finish(t, winner, run, "late", draft()), 410, "work.run_gone");
});

test("a plan can be returned three times, then a manual spec retires it", async () => {
  const t = await team();
  await site(t);
  const list = allowed(await webProfile(t));
  const a = await coordinator(t, "planner", 1);
  for (let i = 0; i <= 3; i++) {
    const q = await ok(ask(t, a, `ask${i}`, list));
    if (i > 0) expect((q.shape as Json).feedback).toBe("Use fewer words.");
    await ok(finish(t, a, q, "draft", draft()));
    const r = await get(t, t.alex, "/requests/site");
    const returned = await post(t, t.alex, "/requests/site/return", {
      if_rev: r.rev,
      note: "Use fewer words.",
    });
    if (i < 3) {
      await ok(Promise.resolve(returned));
      expect((await reqMove(t, t.alex, "site", "building")).status).toBe(422);
    } else {
      await expectError(returned, 422, "work.move_refused");
      await ok(
        send(t, "PUT", t.alex, "/requests/site/spec", { if_rev: r.rev, spec: "Manual spec." }),
      );
    }
  }
  const cmds = (((await get(t, t.alex, "/waiting")).items ?? [])[0] as Json).do as string[];
  expect(cmds.some((s) => s.includes("request move site building --if-rev"))).toBe(true);
  await ok(reqMove(t, t.alex, "site", "building"));
  const r = await get(t, t.alex, "/requests/site");
  expect(r.spec).toBe("Manual spec.");
  expect(r.tickets).toEqual([]);
});

test("invalid results and expiry stop after three failures", async () => {
  const t = await team();
  await site(t);
  const list = allowed(await webProfile(t));
  const a = await coordinator(t, "planner", 1);
  const withTicket = (f: (x: Json) => void) => {
    const d = draft();
    f((((d.shape as Json).result as Json).tickets as Json[])[0] as Json);
    return d;
  };
  let q = await ok(ask(t, a, "bad-plan", list));
  const cyclic = withTicket((x) => {
    x.blocked_by = [2];
  });
  expect((await ok(finish(t, a, q, "bad", cyclic))).shape).toBe("ready");
  q = await ok(ask(t, a, "bad-profile", list));
  const unknown = withTicket((x) => {
    x.profile = "unknown";
  });
  expect((await ok(finish(t, a, q, "bad", unknown))).shape).toBe("ready");
  q = await ok(ask(t, a, "expires", list));
  t.srv.clock.advance(11 * 60_000);
  expect((await ok(ask(t, a, "sweep", list))).run).toBeNull();
  const r = await get(t, t.alex, "/requests/site");
  const shape = r.shape as Json;
  expect([shape.failed, shape.status]).toEqual([3, "manual"]);
  expect(String(shape.why)).toContain("expired");
  const expired = (r.log as Json[]).findLast((e) => e.op === "shape_failed") as Json;
  expect(expired.run_id).toBe((q.run as Json).id);
  await expectError(await finish(t, a, q, "late", draft()), 410, "work.run_gone");
});

test("a cancelled blocker leaves the planned dependent waiting", async () => {
  const t = await team();
  await site(t);
  const list = allowed(await webProfile(t));
  const a = await coordinator(t, "planner", 1);
  const q = await ok(ask(t, a, "plan", list));
  await ok(finish(t, a, q, "draft", draft()));
  await ok(reqMove(t, t.alex, "site", "building"));
  await ok(go(t, t.alex, 1, "cancelled"));
  const second = await get(t, t.alex, "/requests/site/tickets/2");
  expect([second.state, second.waits]).toEqual(["backlog", "person"]);
  const lines = await thread(t, t.alex, second.thread_id);
  expect(lines.some((s) => s.includes("site#1 was cancelled"))).toBe(true);
});

test("legacy claim attribution requires one run at the original revision", async () => {
  const t = await team();
  await site(t);
  const list = allowed(await webProfile(t));
  const planner = await coordinator(t, "planner", 9);
  const id = String(((await ok(ask(t, planner, "old-claim", list))).run as Json).id);
  const db = getProjectDb(t.srv.state.projects, t.pid);
  // The frozen migration created source rows with timestamp zero and left shape journal links empty.
  const item = write(db, (c) => {
    c.run("UPDATE work_sources SET created_at=0 WHERE run_id=?1", [id]);
    c.run("UPDATE work_log SET run_id=NULL WHERE run_id=?1", [id]);
    return String(
      (
        c.query("SELECT request_id FROM work_shape_runs WHERE id=?1").get(id) as {
          request_id: string;
        }
      ).request_id,
    );
  });
  const claimEntry = () => workLog(db, item).find((e) => e.op === "shape_claim");
  expect(claimEntry()?.run_id).toBe(id);
  const stored = write(db, (c) =>
    c.query("SELECT run_id FROM work_log WHERE item_id=?1 AND op='shape_claim'").get(item),
  ) as { run_id: string | null };
  expect(stored.run_id).toBeNull();
  write(db, (c) =>
    c.run("UPDATE work_log SET rev=rev+100 WHERE item_id=?1 AND op='shape_claim'", [item]),
  );
  expect(claimEntry()?.run_id).toBeNull();
  write(db, (c) => {
    c.run("UPDATE work_log SET rev=rev-100 WHERE item_id=?1 AND op='shape_claim'", [item]);
    c.run("UPDATE work_shape_runs SET state='done' WHERE id=?1", [id]);
    c.run(
      `INSERT INTO work_shape_runs(id,request_id,request_rev,agent_id,device_id,lease_until,state,repo,url,base,profiles,claim_key,claim_digest)
       SELECT 'ambiguous',request_id,request_rev,agent_id,device_id,lease_until,'done',repo,url,base,profiles,'other-key',claim_digest FROM work_shape_runs WHERE id=?1`,
      [id],
    );
    c.run(
      `INSERT INTO work_sources(run_id,item_kind,item_id,agent_id,device_id,mode,created_at)
       SELECT 'ambiguous',item_kind,item_id,agent_id,device_id,mode,0 FROM work_sources WHERE run_id=?1`,
      [id],
    );
  });
  expect(claimEntry()?.run_id).toBeNull();
});

const ONE_ROUND =
  "Only one round of questions is allowed. Put any remaining unknowns in Assumptions.";
const oneQuestion = () =>
  report({
    kind: "questions",
    questions: [{ text: "Use a team page?", options: ["Yes", "No"], recommended: 1 }],
  });

test("the hand-off tells the Coordinator whether it may ask, and the refusal reaches the next claim", async () => {
  const t = await team();
  await site(t);
  const list = allowed(await webProfile(t));
  const c = await coordinator(t, "planner", 1);
  let q = await ok(ask(t, c, "fresh", list));
  expect((q.shape as Json).may_ask).toBe(true);
  expect((q.shape as Json).may_end_covered).toBe(false);
  await ok(finish(t, c, q, "questions", oneQuestion()));
  const r = await get(t, t.alex, "/requests/site");
  await ok(post(t, t.alex, "/requests/site/answer", { if_rev: r.rev, round: 1, choices: "1a" }));
  q = await ok(ask(t, c, "used", list));
  expect((q.shape as Json).may_ask).toBe(false);
  const refused = await ok(finish(t, c, q, "again", oneQuestion()));
  expect(refused.shape).toBe("ready");
  expect(refused.why).toBe(ONE_ROUND);
  q = await ok(ask(t, c, "retry", list));
  expect((q.shape as Json).previous_refusal).toBe(ONE_ROUND);
  expect((q.shape as Json).may_ask).toBe(false);
});

test("a Request returned with feedback may end as covered; any other answer is refused", async () => {
  const t = await team();
  await site(t);
  const list = allowed(await webProfile(t));
  const c = await coordinator(t, "planner", 1);
  const explanation = "The page already exists, nothing to build.";
  const answer = () => report({ kind: "answer", text: explanation });
  let q = await ok(ask(t, c, "plain", list));
  const refused = await ok(finish(t, c, q, "no-feedback", answer()));
  expect(refused.shape).toBe("ready");
  expect(String(refused.why)).toContain("came from another project");
  q = await ok(ask(t, c, "draft", list));
  await ok(finish(t, c, q, "draft", draft()));
  const r = await get(t, t.alex, "/requests/site");
  await ok(post(t, t.alex, "/requests/site/return", { if_rev: r.rev, note: "Check the page." }));
  q = await ok(ask(t, c, "returned", list));
  expect((q.shape as Json).may_end_covered).toBe(true);
  const ended = await ok(finish(t, c, q, "covered", answer()));
  expect([ended.request_state, ended.shape]).toEqual(["done", "answered"]);
  const done = await get(t, t.alex, "/requests/site");
  expect(done.state).toBe("done");
  expect(done.tickets).toEqual([]);
  const entry = (done.log as Json[]).findLast((e) => e.op === "shape_answered") as Json;
  expect(String(entry.note)).toContain(explanation);
  const words = await thread(t, t.alex, done.thread_id);
  expect(words.some((s) => s.includes(explanation))).toBe(true);
});

test("recovery only checks existing shape receipts", async () => {
  const t = await team();
  await site(t);
  const list = allowed(await webProfile(t));
  const c = await coordinator(t, "planner", 1);
  const body = { key: "s", allowed: list };
  expect((await ok(post(t, c, "/shape-runs/claim?replay_only=true", body))).run).toBeNull();
  const first = (await ok(post(t, c, "/shape-runs/claim", body))).run as Json;
  expect(typeof first.id).toBe("string");
  const saved = (await ok(post(t, c, "/shape-runs/claim?replay_only=true", body))).run as Json;
  expect([saved.id, saved.fence]).toEqual([first.id, first.fence]);
});
