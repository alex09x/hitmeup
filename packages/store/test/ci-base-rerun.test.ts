/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The rerun hold of a base branch (no Rust counterpart): a rerun report holds
// the Queue of the base (admission, claim and landing, every Ticket) until a
// green or red report of the repository, or until it lapses; and a red period
// keeps what its heads reported of the rerun, each fact with its head.

import { expect, test } from "bun:test";
import { read } from "../src/conn.ts";
import { type CiReport, ciBase, ciBaseReport, ciNext, ciStop } from "../src/project/ci-base.ts";
import {
  CI_RERUN_HOLD_MS,
  ciRerunning,
  ciRerunReport,
  rerunTx,
} from "../src/project/ci-base-rerun.ts";
import { queueAttention, queuePeek, queueProblem } from "../src/project/queue.ts";
import { queueAdmissions, queueAdmit } from "../src/project/queue-intake.ts";
import { workSetRepo } from "../src/project/work-setup.ts";
import { resubmitWorld, sha } from "./resubmit-support.ts";

const report = (state: "green" | "red", head: string, more: Partial<CiReport> = {}): CiReport => ({
  repo: "app",
  branch: "main",
  state,
  head_sha: sha(head),
  run_url: state === "red" ? "https://github.com/acme/shop/actions/runs/1" : null,
  excerpt: state === "red" ? "FAIL one test" : null,
  first_red_sha: null,
  last_green_sha: null,
  ...more,
});

/**
 * Ticket T1 of Request R1 with a green candidate on base `main` of repository `app`, a Queue
 * device of agent QUE enrolled for it, and a clock to move. `queued`: T1 waits in the Queue
 * already; else it is accepted and not admitted yet.
 */
function heldWorld(queued = true) {
  const w = resubmitWorld();
  w.who("QUE", "queue", "codex", 4);
  workSetRepo(w.db, "app", "/srv/app.git", "main", null, "O", 1);
  w.sql((c) =>
    c.run(
      "INSERT INTO work_queue_devices(device_id,agent_id,repo,url,branch) VALUES ('D-QUE','QUE','app','/srv/app.git','main')",
    ),
  );
  const candidate = w.built().id;
  let at = 5_000_000;
  // The world set its clock already (setClock sets it once): this one replaces it.
  w.db.clock = () => at;
  w.sql((c) => {
    c.query(
      "UPDATE work_tickets SET state=?2, waits=NULL, accepted_candidate_id=?1 WHERE id='T1'",
    ).run(candidate, queued ? "queue" : "accepted");
    if (queued)
      c.query(
        `INSERT INTO work_queue(ticket_id,accepted_rev,candidate_id,repo,url,branch,phase)
           VALUES ('T1',1,?1,'app','/srv/app.git','main','waiting')`,
      ).run(candidate);
  });
  const app = (state: "green" | "red", head: string, more: Partial<CiReport> = {}) =>
    ciBaseReport(w.db, report(state, head, more), w.b.by(at), { open: null, close: null });
  const rerun = (head: string, repo = "app", branch = "main") =>
    ciRerunReport(w.db, { repo, branch, head_sha: sha(head) }, at);
  const code = () => queueAttention(w.db, w.ticket());
  const peek = () => queuePeek(w.db, "app")?.ticket ?? null;
  const stop = (request = "R1") => read(w.db, (c) => ciStop(c, "app", "main", request, at));
  const phase = (p: string) => w.sql((c) => c.run(`UPDATE work_queue SET phase='${p}'`));
  const move = (ms: number) => {
    at += ms;
  };
  const admissions = () => queueAdmissions(w.db).map(([id]) => id);
  const admit = () =>
    queueAdmit(w.db, "T1", w.ticket().rev, { actor: "QUE", role: null, now: at }, null, 4096);
  return { w, app, rerun, code, peek, stop, phase, move, admissions, admit };
}

test("c1: a rerun report holds every Ticket of the base, even when the base was green, and changes no state", () => {
  const s = heldWorld();
  s.app("green", "a");
  const kept = ciBase(s.w.db, "app");
  expect(s.code()).toBe("waiting");
  expect(s.peek()).toBe("T1");
  const first = s.rerun("b");
  expect(first).toMatchObject({ fresh: true, hold: { branch: "main", head_sha: sha("b") } });
  // The kept state and the Requests are untouched; the board shows the head under hold.
  expect(ciBase(s.w.db, "app")).toEqual(kept);
  expect(ciRerunning(s.w.db, "app", "main", 5_000_000)).toMatchObject({ head_sha: sha("b") });
  // The board's queue code and reason, the claim and the landing step all refuse T1.
  expect(s.code()).toBe("base_rerun");
  expect(queueProblem(s.w.db, "T1")).toContain(`failed jobs of base head ${sha("b")}`);
  expect(s.peek()).toBeNull();
  expect(s.stop()).toContain("being rerun once. The Queue continues when that settles.");
  // A refresh of the same head is no new hold; another head is.
  s.move(60_000);
  expect(s.rerun("b").fresh).toBe(false);
  expect(s.rerun("c").fresh).toBe(true);
  // An entry with a landing intent is settled, as with a red base, but its landing step refuses.
  s.phase("landing");
  expect(s.code()).not.toBe("base_rerun");
  expect(s.peek()).toBe("T1");
  expect(s.stop()).toContain(sha("c"));
});

test("c1: the hold keeps an accepted Ticket out of the Queue, on a green base, until green", () => {
  const s = heldWorld(false);
  s.app("green", "a");
  expect(s.admissions()).toEqual(["T1"]);
  expect(queueProblem(s.w.db, "T1")).toBeNull();
  s.rerun("b");
  // Admission refuses T1: it is not offered, a direct admit is refused, and it stays accepted.
  expect(s.admissions()).toEqual([]);
  expect(s.admit()).toBe(false);
  expect(s.w.ticket().state).toBe("accepted");
  expect(s.code()).toBe("base_rerun");
  expect(queueProblem(s.w.db, "T1")).toContain(`failed jobs of base head ${sha("b")}`);
  // The green report of the head settles the hold: T1 is offered and admitted.
  s.app("green", "b");
  expect(s.code()).not.toBe("base_rerun");
  expect(queueProblem(s.w.db, "T1")).toBeNull();
  expect(s.admissions()).toEqual(["T1"]);
  expect(s.admit()).toBe(true);
  expect(s.w.ticket().state).toBe("queue");
});

test("c1: a red report after the hold admits as a red base does; a lapsed hold admits too", () => {
  const s = heldWorld(false);
  s.rerun("b");
  expect(s.admissions()).toEqual([]);
  s.app("red", "b", { rerun: true });
  expect(s.admissions()).toEqual(["T1"]);
  s.rerun("c");
  expect(s.admit()).toBe(false);
  s.move(CI_RERUN_HOLD_MS + 1);
  expect(s.admissions()).toEqual(["T1"]);
  expect(s.admit()).toBe(true);
});

test("a withdrawn accepted Ticket has no rerun problem", () => {
  const s = heldWorld(false);
  s.rerun("b");
  expect(queueProblem(s.w.db, "T1")).not.toBeNull();
  s.w.sql((c) => c.run("UPDATE work_tickets SET queue_hold=1 WHERE id='T1'"));
  expect(s.code()).toBe("withdrawn");
  expect(queueProblem(s.w.db, "T1")).toBeNull();
});

test("c1: the hold stops the fix main Ticket that a red base lets through", () => {
  const s = heldWorld();
  s.app("red", "a");
  // R1 is the fix main Request of the red period: the red state lets its Ticket through.
  s.w.sql((c) => c.run("UPDATE ci_base SET request_id='R1' WHERE repo='app'"));
  expect(s.code()).toBe("waiting");
  expect(s.peek()).toBe("T1");
  expect(s.stop()).toBeNull();
  expect(s.stop("OTHER")).toContain("is red since");
  s.rerun("b");
  expect(s.code()).toBe("base_rerun");
  expect(s.peek()).toBeNull();
  expect(s.stop()).toContain("being rerun once");
  expect(s.stop("OTHER")).toContain("being rerun once");
});

test("c2: a green report and a red report each remove the hold", () => {
  const s = heldWorld();
  s.rerun("a");
  expect(s.peek()).toBeNull();
  expect(s.app("green", "a").unheld).toBe(true);
  expect(read(s.w.db, (c) => rerunTx(c, "app"))).toBeNull();
  expect([s.code(), s.peek()]).toEqual(["waiting", "T1"]);
  s.rerun("b");
  expect(s.code()).toBe("base_rerun");
  const red = s.app("red", "b", { rerun: true, pr_passed: true });
  expect(red.unheld).toBe(true);
  expect(red.base).toMatchObject({ state: "red", rerun: true, pr_passed: true });
  expect(read(s.w.db, (c) => rerunTx(c, "app"))).toBeNull();
  // Red stops the Queue as before, with its own code.
  expect([s.code(), s.peek()]).toEqual(["base_red", null]);
  expect(s.app("red", "b").unheld).toBe(false);
});

test("c2: a green report of an older commit than the hold's head ends the hold and the red period", () => {
  const s = heldWorld();
  s.app("red", "a");
  // The head `c` is still running; the rerun of the red commit `b` below it is held for `c`.
  s.rerun("c");
  expect([s.code(), s.peek()]).toEqual(["base_rerun", null]);
  // The rerun of `b` passed: green is reported for `b`, not for the head.
  const g = s.app("green", "b");
  expect([g.unheld, g.ended]).toEqual([true, true]);
  expect(read(s.w.db, (c) => rerunTx(c, "app"))).toBeNull();
  expect(ciBase(s.w.db, "app")).toMatchObject({ state: "green", head_sha: sha("b") });
  expect([s.code(), s.peek(), s.stop()]).toEqual(["waiting", "T1", null]);
});

test("c2: a hold not refreshed within the limit no longer stops the Queue", () => {
  const s = heldWorld();
  s.rerun("a");
  s.move(CI_RERUN_HOLD_MS);
  expect(s.code()).toBe("base_rerun");
  s.move(1);
  expect([s.code(), s.peek(), s.stop()]).toEqual(["waiting", "T1", null]);
  expect(ciRerunning(s.w.db, "app", "main", 5_000_000 + CI_RERUN_HOLD_MS + 1)).toBeNull();
  // A refresh after the lapse is a new hold, and stops it again.
  expect(s.rerun("a").fresh).toBe(true);
  expect(s.peek()).toBeNull();
});

test("c2: a hold for another branch or another repository does not stop the Queue", () => {
  const s = heldWorld();
  s.rerun("a", "app", "trunk");
  expect([s.code(), s.peek(), s.stop()]).toEqual(["waiting", "T1", null]);
  s.rerun("a", "web", "main");
  expect([s.code(), s.peek(), s.stop()]).toEqual(["waiting", "T1", null]);
  // A green report of web removes web's hold only.
  ciBaseReport(s.w.db, report("green", "a", { repo: "web" }), s.w.b.by(1), {
    open: null,
    close: null,
  });
  expect(read(s.w.db, (c) => rerunTx(c, "web"))).toBeNull();
  expect(read(s.w.db, (c) => rerunTx(c, "app"))).toMatchObject({ branch: "trunk" });
});

test("a red period keeps the rerun facts of its heads, each with its head, through green until the next period", () => {
  const none = { rerun: false, rerun_sha: null, pr_passed: false, pr_passed_sha: null };
  const g = ciNext(null, report("green", "a"), 1);
  expect(g).toMatchObject(none);
  const r1 = ciNext(g, report("red", "b", { rerun: true, pr_passed: true }), 2);
  const of = (h: string) => ({
    rerun: true,
    rerun_sha: sha(h),
    pr_passed: true,
    pr_passed_sha: sha(h),
  });
  expect(r1).toMatchObject(of("b"));
  // A repeat of the head, and a newer head that reports neither, keep the facts of head b.
  expect(ciNext(r1, report("red", "b"), 3)).toMatchObject(of("b"));
  const r2 = ciNext(r1, report("red", "c"), 3);
  expect(r2).toMatchObject(of("b"));
  // A newer head that reports a fact takes it over; the other stays with head b.
  expect(ciNext(r2, report("red", "d", { rerun: true }), 4)).toMatchObject({
    rerun_sha: sha("d"),
    pr_passed_sha: sha("b"),
  });
  // Green keeps the facts of the period it ended (as its Request); the next period starts bare.
  const g2 = ciNext(r2, report("green", "e", { rerun: true }), 5);
  expect(g2).toMatchObject({ state: "green", ...of("b") });
  expect(ciNext(g2, report("red", "f"), 6)).toMatchObject(none);
  expect(ciNext(g, report("red", "b"), 2)).toMatchObject(none);
  // Another branch starts again, with no facts.
  expect(ciNext(r1, report("green", "a", { branch: "trunk" }), 7)).toMatchObject(none);
});

test("the store keeps the facts with their heads", () => {
  const s = heldWorld();
  s.app("red", "b", { pr_passed: true });
  s.app("red", "c", { rerun: true });
  expect(ciBase(s.w.db, "app")).toMatchObject({
    rerun: true,
    rerun_sha: sha("c"),
    pr_passed: true,
    pr_passed_sha: sha("b"),
  });
  s.app("green", "d");
  expect(ciBase(s.w.db, "app")).toMatchObject({ state: "green", rerun_sha: sha("c") });
  // A fact without its head (or a head without its fact) is refused.
  expect(() => s.w.sql((c) => c.run("UPDATE ci_base SET rerun_sha=NULL"))).toThrow();
  expect(() => s.w.sql((c) => c.run("UPDATE ci_base SET pr_passed=0"))).toThrow();
});
