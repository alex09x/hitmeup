/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The CI state of the base branch (no Rust counterpart): a project file of
// the schema before it migrates with its data intact; a red head opens one
// urgent Request for the red period and a repeat opens none; a green head
// clears the state and cancels the Request nobody took, while a Request that
// was taken stays open. The rerun hold is tested in ci-base-rerun.test.ts.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { CI_LOG_MAX } from "@hitmeup/proto";
import { open, read } from "../src/conn.ts";
import * as migrate from "../src/migrate.ts";
import {
  type CiPlan,
  type CiReport,
  ciBase,
  ciBaseReport,
  ciBases,
  ciHolds,
  ciNext,
} from "../src/project/ci-base.ts";
import { closeProject, openProject } from "../src/project/index.ts";
import { PROJECT } from "../src/schema/index.ts";
import { lineIn, newBoard } from "./board-support.ts";
import { projectBelow } from "./migrate-support.ts";
import { tempDir } from "./support.ts";

const ALL = "P1";
const sha = (c: string) => c.repeat(40);

const report = (state: "green" | "red", head: string, more: Partial<CiReport> = {}): CiReport => ({
  repo: "web",
  branch: "main",
  state,
  head_sha: sha(head),
  run_url: state === "red" ? "https://github.com/acme/shop/actions/runs/1" : null,
  excerpt: state === "red" ? "FAIL one test" : null,
  first_red_sha: null,
  last_green_sha: null,
  ...more,
});

test("a project of v105 migrates with its data intact, priority normal, and an empty CI table", () => {
  const path = join(tempDir(), "project.db");
  const at = PROJECT.findIndex(([v]) => v === 106);
  expect(at).toBeGreaterThan(0);
  const c = open(path);
  migrate.run(c, path, PROJECT.slice(0, at));
  c.run(`
    INSERT INTO meta(key,value) VALUES('project_id','P');
    INSERT INTO principals(id,name,kind,account_id,role,created_at)
      VALUES('A','alex','human','ACCOUNT','owner',1);
    INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
      VALUES('R','site','Site','building','P','RMSG','A',1,1);
    INSERT INTO work_tickets(id,request_id,n,title,profile,state,rev,thread_id,created_by,created_at,updated_at,criteria_rev,fence)
      VALUES('T1','R',1,'One','web','ready',4,'M1','A',1,1,1,2);`);
  const dump = (db: Database) =>
    ["principals", "work_requests", "work_tickets"].map((t) =>
      db
        .query(`SELECT * FROM ${t} ORDER BY 1`)
        .all()
        .map((row) => {
          const r = { ...(row as Record<string, unknown>) };
          // priority: added by 0f52c0c4 (v106), the migration under test.
          if (t === "work_requests") delete r.priority;
          // Later migrations add these columns with a default: lead_rounds in
          // 19759d83 (v115), review_returns in 0d99bcea (v119), group_reopens
          // in v138.
          if (t === "work_tickets") {
            delete r.lead_rounds;
            delete r.review_returns;
            delete r.group_reopens;
            delete r.review_rounds;
            delete r.review_cap_fix;
          }
          return r;
        }),
    );
  const before = dump(c);
  c.close();

  closeProject(openProject(path));
  const raw = new Database(path);
  expect(dump(raw)).toEqual(before);
  expect(
    raw.query("SELECT review_rounds, review_cap_fix FROM work_tickets WHERE id='T1'").get(),
  ).toEqual({ review_rounds: 0, review_cap_fix: 0 });
  expect(raw.query("SELECT priority FROM work_requests WHERE id='R'").get()).toEqual({
    priority: "normal",
  });
  // The migration creates ci_base, and it starts empty.
  expect(
    raw.query("SELECT name FROM sqlite_master WHERE type='table' AND name='ci_base'").get(),
  ).toEqual({ name: "ci_base" });
  expect(raw.query("SELECT count(*) AS n FROM ci_base").get()).toEqual({ n: 0 });
  const v = raw.query("SELECT value FROM meta WHERE key='schema_version'").get() as {
    value: string;
  };
  expect(Number(v.value)).toBe(PROJECT[PROJECT.length - 1]?.[0] ?? 0);
  // The new table and column hold their rules.
  expect(() =>
    raw.run(`INSERT INTO ci_base(repo,branch,state,head_sha,changed_at,updated_at)
      VALUES('web','main','blue','x',1,1)`),
  ).toThrow();
  expect(() => raw.run("UPDATE work_requests SET priority='first' WHERE id='R'")).toThrow();
  raw.close();
});

test("the state follows the reports: red keeps its first commit, green keeps the head as the last green", () => {
  const g1 = ciNext(null, report("green", "a"), 10);
  expect(g1).toMatchObject({ state: "green", last_green_sha: sha("a"), first_red_sha: null });
  const r1 = ciNext(g1, report("red", "b"), 20);
  expect(r1).toMatchObject({
    state: "red",
    first_red_sha: sha("b"),
    last_green_sha: sha("a"),
    changed_at: 20,
  });
  const r2 = ciNext(r1, report("red", "c", { first_red_sha: sha("z") }), 30);
  expect(r2).toMatchObject({ first_red_sha: sha("b"), head_sha: sha("c"), changed_at: 20 });
  const g2 = ciNext(r2, report("green", "d"), 40);
  expect(g2).toMatchObject({
    state: "green",
    last_green_sha: sha("d"),
    first_red_sha: null,
    run_url: null,
    excerpt: null,
    changed_at: 40,
  });
  // A red seen with no green before takes the commits the watcher knows; another branch starts again.
  const known = ciNext(
    null,
    report("red", "e", { first_red_sha: sha("c"), last_green_sha: sha("b") }),
    5,
  );
  expect(known).toMatchObject({ first_red_sha: sha("c"), last_green_sha: sha("b") });
  const other = ciNext(r1, report("green", "f", { branch: "trunk" }), 50);
  expect(other).toMatchObject({ branch: "trunk", changed_at: 50 });
});

function world() {
  const b = newBoard();
  let n = 500;
  const plan = (code: string, head: string): CiPlan => {
    n += 1;
    const id = `Q${n}`;
    const request = {
      id,
      code,
      title: "fix main",
      text: `red at ${head}`,
      chat_id: ALL,
      priority: "urgent" as const,
    };
    return { open: { request, post: lineIn(ALL, `L${n}`, `L${n}`, n) }, close: null };
  };
  const closing = (thread: string): CiPlan => {
    n += 1;
    const post = lineIn(ALL, `C${n}`, thread, n);
    return { open: null, close: { post, pending_body: "waits", tickets: [], body_chars: 4096 } };
  };
  const send = (rep: CiReport, p: CiPlan) => ciBaseReport(b.db, rep, b.by(n + 1), p);
  return { b, plan, closing, send };
}

test("a red head opens one urgent Request; a repeated red opens none", () => {
  const { b, plan, send } = world();
  send(report("green", "a"), { open: null, close: null });
  const out = send(report("red", "b"), plan("fixmain", "b"));
  expect(out).toMatchObject({ started: true, ended: false });
  expect(out.opened).toMatchObject({ code: "fixmain", state: "inbox", priority: "urgent" });
  expect(ciBase(b.db, "web")).toMatchObject({
    state: "red",
    first_red_sha: sha("b"),
    last_green_sha: sha("a"),
    request_id: out.opened?.id,
    excerpt: "FAIL one test",
  });
  // The same red again and a newer red commit: the period has its Request, and the plan is not used.
  const again = send(report("red", "b"), plan("fixmain2", "b"));
  const newer = send(report("red", "c"), plan("fixmain3", "c"));
  for (const x of [again, newer]) {
    expect(x).toMatchObject({ started: false, ended: false, opened: null, closed: null });
  }
  expect(ciBase(b.db, "web")).toMatchObject({ head_sha: sha("c"), first_red_sha: sha("b") });
  expect(ciBases(b.db)).toHaveLength(1);
});

test("a green head cancels the Request nobody took and keeps one that was taken", () => {
  const { b, plan, closing, send } = world();
  const red = send(report("red", "b"), plan("fixmain", "b"));
  const first = red.opened;
  if (first === null) throw new Error("no Request");
  const done = send(report("green", "c"), closing(first.thread_id));
  expect(done).toMatchObject({ started: false, ended: true });
  expect(done.closed).toMatchObject({ id: first.id, state: "cancelled" });
  expect(ciBase(b.db, "web")).toMatchObject({
    state: "green",
    first_red_sha: null,
    last_green_sha: sha("c"),
  });
  // A second red period: a new Request; this time it is taken into Shaping before the head turns green.
  const second = send(report("red", "d"), plan("fixmain2", "d")).opened;
  if (second === null) throw new Error("no second Request");
  expect(second.id).not.toBe(first.id);
  b.moved(second, "shaping");
  const kept = send(report("green", "e"), closing(second.thread_id));
  expect(kept).toMatchObject({ ended: true, closed: null });
  expect(ciBase(b.db, "web")).toMatchObject({ state: "green", request_id: second.id });
});

test("a red base holds every Ticket but those of its own fix main Request", () => {
  const { b, plan, send } = world();
  const red = send(report("red", "b"), plan("fixmain", "b"));
  const fix = red.opened?.id ?? "";
  // The exemption is intended: the Tickets that fix the base must land, or it stays red.
  expect(read(b.db, (c) => ciHolds(c, "web", "main", fix))).toBeNull();
  expect(read(b.db, (c) => ciHolds(c, "web", "main", "OTHER"))).toMatchObject({ state: "red" });
  // Another branch is not held; a green base holds nothing.
  expect(read(b.db, (c) => ciHolds(c, "web", "trunk", "OTHER"))).toBeNull();
  send(report("green", "c"), { open: null, close: null });
  expect(read(b.db, (c) => ciHolds(c, "web", "main", "OTHER"))).toBeNull();
});

const standRed = (head: string, more: Partial<CiReport> = {}): CiReport =>
  report("red", head, {
    source: "stand",
    run_url: "/v1/projects/shop/ci/base/web/log",
    excerpt: "FAIL one test",
    log: `full log of ${head}\nFAIL one test`,
    ...more,
  });

test("a stand report keeps its source and log; a report without them is a GitHub one", () => {
  const { b, plan, send } = world();
  const gh = send(report("green", "a"), { open: null, close: null });
  expect(gh.base).toMatchObject({ source: "github", log: null });
  const red = send(standRed("b"), plan("fixmain", "b"));
  expect(red.base).toMatchObject({ source: "stand", log: "full log of b\nFAIL one test" });
  expect(ciBase(b.db, "web")).toMatchObject({
    state: "red",
    source: "stand",
    log: "full log of b\nFAIL one test",
    run_url: "/v1/projects/shop/ci/base/web/log",
  });
  // A GitHub report after it takes the state back as its own: the last writer wins.
  send(report("red", "c"), plan("fixmain2", "c"));
  expect(ciBase(b.db, "web")).toMatchObject({ source: "github", log: null });
  // A stand green keeps its log, and the repeated writes leave one row.
  send(
    { ...report("green", "d"), source: "stand", log: "all passed" },
    { open: null, close: null },
  );
  expect(ciBase(b.db, "web")).toMatchObject({ state: "green", source: "stand", log: "all passed" });
  expect(ciBases(b.db)).toHaveLength(1);
});

test("a log is kept as far as its limit allows, and an empty one is none", () => {
  const { b, plan, send } = world();
  send(standRed("a", { log: "x".repeat(CI_LOG_MAX + 500) }), plan("fixmain", "a"));
  expect(ciBase(b.db, "web")?.log).toHaveLength(CI_LOG_MAX);
  send(standRed("b", { log: "" }), plan("fixmain2", "b"));
  expect(ciBase(b.db, "web")?.log).toBeNull();
});

test("a red stand report opens exactly one urgent Request; a green one cancels it while untaken", () => {
  const { b, plan, closing, send } = world();
  send({ ...report("green", "a"), source: "stand" }, { open: null, close: null });
  const out = send(standRed("b"), plan("fixmain", "b"));
  expect(out).toMatchObject({ started: true, ended: false });
  expect(out.opened).toMatchObject({ code: "fixmain", state: "inbox", priority: "urgent" });
  // The same red again, and a newer red commit, open nothing more.
  for (const x of [
    send(standRed("b"), plan("fixmain2", "b")),
    send(standRed("c"), plan("fixmain3", "c")),
  ]) {
    expect(x).toMatchObject({ started: false, opened: null, closed: null });
  }
  const urgent = read(b.db, (c) =>
    c
      .query("SELECT count(*) AS n FROM work_requests WHERE priority='urgent' AND title='fix main'")
      .get(),
  );
  expect(urgent).toEqual({ n: 1 });
  expect(read(b.db, (c) => ciHolds(c, "web", "main", "OTHER"))).toMatchObject({
    state: "red",
    source: "stand",
  });
  const first = out.opened;
  if (first === null) throw new Error("no Request");
  const done = send(
    { ...report("green", "d"), source: "stand", log: "ok" },
    closing(first.thread_id),
  );
  expect(done).toMatchObject({ started: false, ended: true });
  expect(done.closed).toMatchObject({ id: first.id, state: "cancelled" });
  expect(ciBase(b.db, "web")).toMatchObject({
    state: "green",
    source: "stand",
    first_red_sha: null,
  });
  expect(read(b.db, (c) => ciHolds(c, "web", "main", "OTHER"))).toBeNull();
});

test("c5: a project of v113 gets source github and no log on its rows, and the new columns hold their rules", () => {
  const path = projectBelow(114, (c) => {
    c.run(`
      INSERT INTO principals(id,name,kind,account_id,role,created_at)
        VALUES('A','alex','human','ACCOUNT','owner',1);
      INSERT INTO ci_base(repo,branch,state,head_sha,run_url,excerpt,changed_at,updated_at)
        VALUES('web','main','red','${sha("a")}','https://example.test/run/1','FAIL',1,2);`);
  });
  const before = new Database(path);
  expect(before.query("SELECT value FROM meta WHERE key='schema_version'").get()).toEqual({
    value: "113",
  });
  const kept = before.query("SELECT * FROM ci_base").all();
  before.close();

  closeProject(openProject(path));
  const raw = new Database(path);
  const v = raw.query("SELECT value FROM meta WHERE key='schema_version'").get() as {
    value: string;
  };
  expect(Number(v.value)).toBe(PROJECT[PROJECT.length - 1]?.[0] ?? 0);
  expect(Number(v.value)).toBeGreaterThanOrEqual(114);
  // rerun, pr_passed and their heads: added with 0 and none by v131, a later migration.
  expect(raw.query("SELECT * FROM ci_base").all()).toEqual(
    kept.map((r) => ({
      ...(r as Record<string, unknown>),
      source: "github",
      log: null,
      rerun: 0,
      pr_passed: 0,
      rerun_sha: null,
      pr_passed_sha: null,
    })),
  );
  const ins = (source: string, log: string | null) =>
    raw.run(
      `INSERT INTO ci_base(repo,branch,state,head_sha,source,log,changed_at,updated_at)
       VALUES (?1,'main','green','x',?2,?3,1,1)`,
      [`r-${source}-${log?.length ?? 0}`, source, log],
    );
  ins("stand", "log");
  ins("github", null);
  expect(() => ins("jenkins", null)).toThrow();
  expect(() => ins("stand", "x".repeat(CI_LOG_MAX + 1))).toThrow();
  ins("stand", "x".repeat(CI_LOG_MAX));
  raw.close();
});
