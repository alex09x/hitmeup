/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The steps of the members of a merge-train batch (no Rust counterpart). Members are written
// into work_queue with their batch columns directly. `release` sends a checking member back to
// waiting; every other way back to waiting (a red base in renew and intent, observed without the
// head) clears batch_id and batch_pos too, while done and retired members keep them; members in
// landing record one PR together, and settling one changes no other.

import { expect, test } from "bun:test";
import { type CiReport, ciBaseReport } from "../src/project/ci-base.ts";
import { queueStep, type Step } from "../src/project/queue-finish.ts";
import { workSetRepo } from "../src/project/work-setup.ts";
import { GREEN, resubmitWorld, sha } from "./resubmit-support.ts";
import { thrown } from "./support.ts";

const BASE = sha("0");
const PR = {
  branch: "hitmeup/batch-1",
  branch_url: null,
  pr_number: 7,
  pr_url: "https://x/pull/7",
};

/**
 * A batch of one member per phase in `phases`: entry `i + 1` of Ticket `T{i+1}`, batch 1, position
 * `i`, fence `4 + i`, on one base. Members past checking hold a chain: old of the first is the
 * base, old of each next one is the head of the one before.
 */
function batch(phases: string[]) {
  const w = resubmitWorld();
  const queue = w.who("QUE", "queue", "codex", 4);
  workSetRepo(w.db, "app", "/srv/app.git", "main", null, "O", 1);
  w.sql((c) => {
    c.run(
      "INSERT INTO work_queue_devices(device_id,agent_id,repo,url,branch) VALUES ('D-QUE','QUE','app','/srv/app.git','main')",
    );
    c.run(
      "INSERT OR IGNORE INTO work_profiles(name,rev,repo,checks,timeout_s,sha256,set_by,set_at) VALUES ('web',1,'app','[]',60,'abc','O',1)",
    );
    const p = c.query<{ sha256: string }, []>("SELECT sha256 FROM work_profiles").get();
    const policy = [
      { profile: "web", rev: 1, sha256: p?.sha256, repo: "app", url: "/srv/app.git", base: "main" },
    ];
    c.query("UPDATE work_queue_devices SET allowed=?1").run(JSON.stringify(policy));
  });
  const heads: string[] = [];
  phases.forEach((phase, i) => {
    const ticket = `T${i + 1}`;
    if (i > 0) w.b.ticket(ticket, "R1");
    const run = w.claim("build", w.builder, null, ticket);
    w.end(run, w.builder, {
      kind: "result",
      base_sha: BASE,
      head_sha: sha("a"),
      ref_name: `hmu/${ticket.toLowerCase()}`,
      facts: GREEN,
      green: true,
      author: { name: "Bob", email: "bob@example.org" },
    });
    heads.push(sha(String.fromCharCode(98 + i)));
    w.sql((c) => {
      c.query(
        "UPDATE work_tickets SET state='queue', waits=NULL, profile='web', accepted_candidate_id=?1 WHERE id=?2",
      ).run(run.id, ticket);
      const rev = c
        .query<{ rev: number }, [string]>("SELECT rev FROM work_tickets WHERE id=?1")
        .get(ticket)?.rev;
      const chained = phase === "landing" || phase === "unknown";
      c.query(
        `INSERT INTO work_queue(id,ticket_id,accepted_rev,candidate_id,repo,url,branch,phase,fence,
                device_id,lease_until,old_sha,head_sha,current_rev,batch_id,batch_pos)
           VALUES (?1,?2,?3,?4,'app','/srv/app.git','main',?5,?6,?7,?8,?9,?10,?3,1,?11)`,
      ).run(
        i + 1,
        ticket,
        rev ?? 1,
        run.id,
        phase,
        4 + i,
        phase === "waiting" ? null : "D-QUE",
        phase === "waiting" ? null : 900_000,
        chained ? (i === 0 ? BASE : (heads[i - 1] ?? null)) : null,
        chained ? (heads[i] ?? null) : null,
        i,
      );
    });
  });
  let n = 0;
  const caller = { agent: queue.agent, session: queue.session };
  /** Step `id` as the Queue does, with its own fence unless `fence` says another. */
  const step = (id: number, s: Step, fence?: number) => {
    n += 1;
    const key = { key: `k${n}`, digest: new TextEncoder().encode(`k${n}`) };
    const lines = { ticket: null, request: null, max: 0 };
    const reply = queueStep(w.db, id, fence ?? 3 + id, caller, key, s, lines);
    return JSON.parse(reply) as { state: string; phase: string; refusals: number };
  };
  const row = (id: number) =>
    w.sql((c) => c.query("SELECT * FROM work_queue WHERE id=?1").get(id)) as Record<
      string,
      unknown
    >;
  const state = (ticket: string) =>
    w.sql(
      (c) =>
        c
          .query<{ state: string }, [string]>("SELECT state FROM work_tickets WHERE id=?1")
          .get(ticket)?.state,
    );
  const red = () => {
    const report: CiReport = {
      repo: "app",
      branch: "main",
      state: "red",
      head_sha: sha("9"),
      run_url: "https://github.com/acme/shop/actions/runs/1",
      excerpt: "FAIL one test",
      first_red_sha: null,
      last_green_sha: null,
    };
    ciBaseReport(w.db, report, w.b.by(2000), { open: null, close: null });
  };
  return { w, step, row, state, red, heads };
}

const cleared = { batch_id: null, batch_pos: null };

test("c1: release sends a checking member back to waiting with its columns cleared", () => {
  const s = batch(["checking", "checking", "landing", "unknown", "waiting"]);
  s.w.sql((c) => c.run("UPDATE work_queue SET refusals=1 WHERE id=1"));
  const v = s.step(1, { kind: "release" });
  expect([v.state, v.phase, v.refusals]).toEqual(["queue", "waiting", 1]);
  expect(s.row(1)).toMatchObject({
    phase: "waiting",
    device_id: null,
    lease_until: null,
    old_sha: null,
    head_sha: null,
    refusals: 1,
    ...cleared,
  });
  expect(s.state("T1")).toBe("queue");
  // The other members keep their place.
  expect(s.row(2)).toMatchObject({ phase: "checking", batch_id: 1, batch_pos: 1 });
});

test("c1: release is refused for a stale fence and for landing, unknown and waiting entries", () => {
  const s = batch(["checking", "landing", "unknown", "waiting"]);
  expect(thrown(() => s.step(1, { kind: "release" }, 3)).kind).toBe("run_gone");
  expect(s.row(1)).toMatchObject({ phase: "checking", batch_id: 1, batch_pos: 0 });
  for (const id of [2, 3, 4]) {
    expect(thrown(() => s.step(id, { kind: "release" })).kind).toBe("run_gone");
    expect(s.row(id)).toMatchObject({ batch_id: 1, batch_pos: id - 1 });
  }
  expect(s.row(2)).toMatchObject({ phase: "landing", old_sha: s.heads[0] });
  expect(s.row(3)).toMatchObject({ phase: "unknown" });
  expect(s.row(4)).toMatchObject({ phase: "waiting" });
});

test("c2: a renew and an intent that the red base sends back clear the batch columns", () => {
  const s = batch(["landing", "checking", "landing"]);
  s.red();
  const renewed = s.step(1, { kind: "renew" });
  expect([renewed.state, renewed.phase]).toEqual(["queue", "waiting"]);
  expect(s.row(1)).toMatchObject({
    phase: "waiting",
    device_id: null,
    lease_until: null,
    ...cleared,
  });
  const old = s.heads[0] ?? "";
  const sent = s.step(2, { kind: "intent", old, head: sha("c"), checks: "{}" });
  expect([sent.state, sent.phase, sent.refusals]).toEqual(["queue", "waiting", 0]);
  expect(s.row(2)).toMatchObject({ phase: "waiting", ...cleared });
  // A member that was not stepped is not touched.
  expect(s.row(3)).toMatchObject({ phase: "landing", batch_id: 1, batch_pos: 2 });
});

test("c2: observed without the head clears the columns, observed with it keeps them (done)", () => {
  const s = batch(["landing", "landing", "landing"]);
  // Member 2 is in landing with the head of member 1 as its old.
  expect(s.row(2)).toMatchObject({ old_sha: s.heads[0] });
  const moved = s.step(2, { kind: "observed", base: sha("7"), contains_head: false });
  expect([moved.state, moved.phase]).toEqual(["queue", "waiting"]);
  expect(s.row(2)).toMatchObject({ phase: "waiting", old_sha: null, head_sha: null, ...cleared });
  const landed = s.step(1, { kind: "observed", base: s.heads[0] ?? "", contains_head: true });
  expect([landed.state, landed.phase]).toEqual(["done", "done"]);
  expect(s.row(1)).toMatchObject({ phase: "done", batch_id: 1, batch_pos: 0 });
  expect(s.row(3)).toMatchObject({ phase: "landing", batch_id: 1, batch_pos: 2 });
});

test("c2: a retired member keeps its batch columns", () => {
  const s = batch(["checking", "checking"]);
  const v = s.step(2, { kind: "red", why: "A person decides.", manual: true, facts: null });
  expect(v.phase).toBe("retired");
  expect(s.row(2)).toMatchObject({ phase: "retired", batch_id: 1, batch_pos: 1 });
  expect(s.row(1)).toMatchObject({ phase: "checking", batch_id: 1, batch_pos: 0 });
});

test("c3: members in landing record one PR each; settling one changes no other", () => {
  const s = batch(["landing", "landing", "landing"]);
  for (const id of [1, 2, 3]) {
    const v = s.step(id, { kind: "gh_waiting", ...PR });
    expect([v.state, v.phase]).toEqual(["queue", "landing"]);
  }
  for (const id of [1, 2, 3]) {
    expect(s.row(id)).toMatchObject({
      phase: "landing",
      gh_state: "waiting",
      pr_number: 7,
      batch_id: 1,
      batch_pos: id - 1,
    });
  }
  // Member 2 is settled with its own fence only.
  const [before1, before3] = [s.row(1), s.row(3)];
  const merge: Step = { kind: "gh_merged", base: s.heads[1] ?? "" };
  expect(thrown(() => s.step(2, merge, 4)).kind).toBe("run_gone");
  expect(s.row(2)).toMatchObject({ phase: "landing" });
  const v = s.step(2, merge);
  expect([v.state, v.phase]).toEqual(["done", "done"]);
  expect(s.row(2)).toMatchObject({ phase: "done", gh_state: "merged", batch_id: 1, batch_pos: 1 });
  expect(s.row(1)).toEqual(before1);
  expect(s.row(3)).toEqual(before3);
  expect([s.state("T1"), s.state("T2"), s.state("T3")]).toEqual(["queue", "done", "queue"]);
  // The others settle with their own fences, as single entries do.
  for (const id of [1, 3]) {
    const settled = s.step(id, { kind: "gh_merged", base: s.heads[id - 1] ?? "" });
    expect([settled.state, settled.phase]).toEqual(["done", "done"]);
    expect(s.row(id)).toMatchObject({ phase: "done", batch_id: 1, batch_pos: id - 1 });
  }
  expect([s.state("T1"), s.state("T2"), s.state("T3")]).toEqual(["done", "done", "done"]);
});

test("c2: a remaining member whose old is the base goes back to waiting by observed", () => {
  const s = batch(["landing", "landing", "landing"]);
  // Member 1 landed; the base is its head, which is the old of member 2.
  s.step(1, { kind: "observed", base: s.heads[0] ?? "", contains_head: true });
  expect(s.row(2)).toMatchObject({ old_sha: s.heads[0] });
  const moved = s.step(2, { kind: "observed", base: s.heads[0] ?? "", contains_head: false });
  expect([moved.state, moved.phase]).toEqual(["queue", "waiting"]);
  expect(s.row(2)).toMatchObject({
    phase: "waiting",
    device_id: null,
    lease_until: null,
    old_sha: null,
    head_sha: null,
    ...cleared,
  });
  expect(s.row(3)).toMatchObject({ phase: "landing", batch_id: 1, batch_pos: 2 });
});
