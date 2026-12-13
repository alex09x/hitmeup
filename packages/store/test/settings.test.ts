/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The work settings in two layers: global defaults in server.db, project
// overrides in project.db, the effective value with its source.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { settings } from "@hitmeup/proto";
import { read, write } from "../src/conn.ts";
import { createProject, type ProjectDb } from "../src/project/index.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import { groupReopensMaxTx } from "../src/project/request-groups-fix.ts";
import {
  bindGlobals,
  effectivePlanApprovalTx,
  effectiveTx,
  projectRows,
  projectSettings,
  resetProjectSetting,
  setProjectSetting,
} from "../src/project/settings.ts";
import {
  limitTx,
  MAX_FIX_ROUNDS,
  MIN_FIX_ROUNDS,
  workDefaultFixRounds,
  workMaxFixRounds,
  workSetMaxFixRounds,
} from "../src/project/work-fix-rounds.ts";
import { PROJECT, SERVER } from "../src/schema/index.ts";
import { insertAccount } from "../src/server/accounts.ts";
import type { ServerDb } from "../src/server/index.ts";
import {
  globalRows,
  globalSettings,
  isServerOwner,
  recordServerOwnerTx,
  resetGlobalSetting,
  setGlobalSetting,
} from "../src/server/settings.ts";
import { account, serverDb, tempDir, thrown } from "./support.ts";

const ESC = "review_failures_before_escalation";

/** A server with its owner (O, the first account) and another account (X). */
function server(): ServerDb {
  const db = serverDb();
  write(db, (c) => {
    insertAccount(c, { ...account("O", "olga"), created_at: 1 });
    insertAccount(c, { ...account("X", "xena"), created_at: 2 });
  });
  return db;
}

const person = (id: string, role: string) => ({
  id,
  name: id.toLowerCase(),
  kind: "human",
  account_id: `acc-${id}`,
  role,
  audit: false,
  about: null,
  created_at: 1,
  paused_at: null,
  removed_at: null,
  roles: [],
});

/** A project of `srv` with an owner (A), an admin (D) and a member (M). */
function project(srv: ServerDb, name = "P1"): ProjectDb {
  const db = createProject(join(tempDir(), `${name}.db`), name);
  insertPrincipal(db, person("A", "owner"));
  insertPrincipal(db, person("D", "admin"));
  insertPrincipal(db, person("M", "member"));
  bindGlobals(db, () => globalSettings(srv));
  return db;
}

const rowOf = (db: ProjectDb, key: settings.Key) => projectRows(db).find((r) => r.key === key);

test("the built-in defaults are the documented ones", () => {
  expect(settings.defaults()).toEqual({
    github_poll_interval_s: 7200,
    ci_watch_interval_s: 300,
    grouping: true,
    group_max_issues: 6,
    ticket_test_scope: "affected",
    group_full_test: true,
    review_failures_before_escalation: 3,
    groups_need_approval: false,
    run_limit_planner_s: 3600,
    run_limit_builder_s: 3600,
    run_limit_reviewer_s: 3600,
    run_limit_grouper_s: 3600,
    run_limit_release_s: 3600,
    release_after_group_merge: false,
    release_rules_keys: [],
    chain_rules: [],
    chain_depth_max: 5,
    plan_approval: "auto",
    plan_review_rounds: 3,
    agent_tool_hints: "",
    deploy_rule: null,
    main_check: null,
    lead_rounds_max: 2,
    max_review_rounds: 3,
    group_reopens_max: 3,
    lead_model: "",
    queue_batch_max: 4,
    release_train_hours: 6,
    release_train_groups: 4,
  });
});

test("main_check is off by default, takes a full check, refuses an empty argv, a bad bound or an unknown key", () => {
  const full = {
    argv: ["prog", "check", "--full"],
    profile: "check",
    min_interval_minutes: 30,
    timeout_s: 1800,
    also_with_github: true,
    repo: "web",
  };
  expect(settings.defaults().main_check).toBeNull();
  const good = settings.check("main_check", full);
  expect(good).toEqual({ ok: true, value: full });
  // Left out: the interval, the time limit and the GitHub switch take their defaults.
  const small = settings.check("main_check", { argv: ["prog"], profile: "check" });
  expect(small).toEqual({
    ok: true,
    value: {
      argv: ["prog"],
      profile: "check",
      min_interval_minutes: 15,
      timeout_s: 1800,
      also_with_github: false,
    },
  });
  for (const bad of [
    { ...full, argv: [] },
    { ...full, argv: [""] },
    { ...full, profile: "" },
    { ...full, profile: "  " },
    { ...full, min_interval_minutes: 0 },
    { ...full, min_interval_minutes: 10_081 },
    { ...full, min_interval_minutes: 1.5 },
    { ...full, timeout_s: 9 },
    { ...full, timeout_s: 86_401 },
    { ...full, also_with_github: "yes" },
    { ...full, extra: 1 },
  ]) {
    expect(settings.check("main_check", bad).ok).toBe(false);
  }
  expect(settings.check("main_check", { ...full, min_interval_minutes: 1, timeout_s: 10 }).ok).toBe(
    true,
  );
  expect(
    settings.check("main_check", { ...full, min_interval_minutes: 10_080, timeout_s: 86_400 }).ok,
  ).toBe(true);
  expect(settings.check("main_check", null).ok).toBe(false);
});

test("main_check: a project value round-trips and a reset returns the row to null", () => {
  const db = project(server());
  expect(rowOf(db, "main_check")).toEqual({
    key: "main_check",
    value: null,
    source: "global",
    global: null,
  });
  const v = {
    argv: ["prog", "check"],
    profile: "check",
    min_interval_minutes: 5,
    timeout_s: 600,
    also_with_github: false,
  };
  setProjectSetting(db, "main_check", v, "A");
  expect(rowOf(db, "main_check")).toMatchObject({ value: v, source: "project" });
  resetProjectSetting(db, "main_check", "A");
  expect(rowOf(db, "main_check")).toMatchObject({ value: null, source: "global" });
});

test("plan_approval takes auto or person, plan_review_rounds 1..10", () => {
  expect(settings.check("plan_approval", "auto").ok).toBe(true);
  expect(settings.check("plan_approval", "person").ok).toBe(true);
  expect(settings.check("plan_approval", "robot").ok).toBe(false);
  expect(settings.check("plan_review_rounds", 1).ok).toBe(true);
  expect(settings.check("plan_review_rounds", 10).ok).toBe(true);
  expect(settings.check("plan_review_rounds", 0).ok).toBe(false);
  expect(settings.check("plan_review_rounds", 11).ok).toBe(false);
});

test("the effective plan_approval is the project override over the global value", () => {
  const db = project(server());
  const eff = () => read(db, (c) => effectivePlanApprovalTx(c));
  expect(eff()).toBe("auto");
  setProjectSetting(db, "plan_approval", "person", "A");
  expect(eff()).toBe("person");
  expect(rowOf(db, "plan_approval")).toMatchObject({ value: "person", source: "project" });
  expect(rowOf(db, "plan_review_rounds")).toMatchObject({ value: 3, source: "global" });
  resetProjectSetting(db, "plan_approval", "A");
  expect(eff()).toBe("auto");
});

test("ci_watch_interval_s is 300 s by default, a project may override it, 60 s is the least", () => {
  const db = project(server());
  expect(rowOf(db, "ci_watch_interval_s")).toEqual({
    key: "ci_watch_interval_s",
    value: 300,
    source: "global",
    global: 300,
  });
  setProjectSetting(db, "ci_watch_interval_s", 90, "A");
  expect(rowOf(db, "ci_watch_interval_s")).toEqual({
    key: "ci_watch_interval_s",
    value: 90,
    source: "project",
    global: 300,
  });
  expect(settings.check("ci_watch_interval_s", 60).ok).toBe(true);
  expect(settings.check("ci_watch_interval_s", 59).ok).toBe(false);
  expect(settings.check("ci_watch_interval_s", 86_401).ok).toBe(false);
});

test("group_reopens_max is 1 to 10 and 3 by default; a project override is the effective limit", () => {
  expect(settings.GROUP_REOPENS_LIMITS).toEqual({ min: 1, max: 10, default: 3 });
  for (const v of [1, 10]) expect(settings.check("group_reopens_max", v).ok).toBe(true);
  for (const v of [0, 11, 2.5, "3", true]) {
    const r = settings.check("group_reopens_max", v);
    expect(r.ok === false && r.why.startsWith("`group_reopens_max`: ")).toBe(true);
  }
  const db = project(server());
  const eff = () => read(db, (c) => groupReopensMaxTx(c));
  expect(eff()).toBe(3);
  expect(rowOf(db, "group_reopens_max")).toEqual({
    key: "group_reopens_max",
    value: 3,
    source: "global",
    global: 3,
  });
  setProjectSetting(db, "group_reopens_max", 5, "A");
  expect(eff()).toBe(5);
  expect(rowOf(db, "group_reopens_max")).toMatchObject({ value: 5, source: "project" });
  for (const v of [0, 11])
    expect(thrown(() => setProjectSetting(db, "group_reopens_max", v, "A")).detail.kind).toBe(
      "invalid",
    );
  expect(eff()).toBe(5);
  resetProjectSetting(db, "group_reopens_max", "A");
  expect(eff()).toBe(3);
});

test("a project without overrides has every global default, from the global layer", () => {
  const db = project(server());
  const rows = projectRows(db);
  expect(rows.map((r) => r.key)).toEqual(settings.KEYS);
  for (const r of rows) {
    expect(r.source).toBe("global");
    expect(r.value).toEqual(settings.defaults()[r.key]);
    expect(r.global).toEqual(r.value);
  }
  expect(projectSettings(db)).toEqual(settings.defaults());
});

test("a global change reaches projects that inherit it, not those that override it", () => {
  const srv = server();
  const inherits = project(srv, "P1");
  const overrides = project(srv, "P2");
  setProjectSetting(overrides, "group_max_issues", 8, "A");
  setGlobalSetting(srv, "group_max_issues", 12, "O", 5);
  expect(rowOf(inherits, "group_max_issues")).toEqual({
    key: "group_max_issues",
    value: 12,
    source: "global",
    global: 12,
  });
  expect(rowOf(overrides, "group_max_issues")).toEqual({
    key: "group_max_issues",
    value: 8,
    source: "project",
    global: 12,
  });
  const g = globalRows(srv).find((r) => r.key === "group_max_issues");
  expect(g).toEqual({ key: "group_max_issues", value: 12, default: 6, set: true });
  resetGlobalSetting(srv, "group_max_issues", "O");
  expect(rowOf(inherits, "group_max_issues")?.value).toBe(6);
  expect(globalRows(srv).every((r) => !r.set)).toBe(true);
});

test("an override reports the project as its source; a reset returns the global value", () => {
  const srv = server();
  const db = project(srv);
  setGlobalSetting(srv, "ticket_test_scope", "full", "O", 5);
  setProjectSetting(db, "ticket_test_scope", "affected", "D");
  expect(rowOf(db, "ticket_test_scope")).toMatchObject({ value: "affected", source: "project" });
  resetProjectSetting(db, "ticket_test_scope", "A");
  expect(rowOf(db, "ticket_test_scope")).toMatchObject({ value: "full", source: "global" });
  // The other rows are untouched by either.
  expect(rowOf(db, "grouping")).toMatchObject({ value: true, source: "global" });
});

test("values of a wrong type or out of range are refused and change nothing", () => {
  const srv = server();
  const db = project(srv);
  const bad: [string, unknown][] = [
    ["github_poll_interval_s", 59],
    ["github_poll_interval_s", 604_801],
    ["github_poll_interval_s", 90.5],
    ["github_poll_interval_s", "7200"],
    ["grouping", "yes"],
    ["group_max_issues", 0],
    ["ticket_test_scope", "some"],
    [ESC, 0],
    [ESC, 11],
    ["run_limit_builder_s", 86_401],
    ["run_limit_builder_s", null],
    ["no_such_setting", 1],
  ];
  for (const [key, v] of bad) {
    expect(thrown(() => setProjectSetting(db, key, v, "A")).detail.kind).toBe("invalid");
    expect(thrown(() => setGlobalSetting(srv, key, v, "O", 5)).detail.kind).toBe("invalid");
  }
  expect(projectSettings(db)).toEqual(settings.defaults());
  expect(globalSettings(srv)).toEqual(settings.defaults());
});

test("only the server's owner writes globals; only project owners and admins write overrides", () => {
  const srv = server();
  const db = project(srv);
  expect([isServerOwner(srv, "O"), isServerOwner(srv, "X")]).toEqual([true, false]);
  expect(thrown(() => setGlobalSetting(srv, "grouping", false, "X", 5)).detail.kind).toBe(
    "forbidden",
  );
  expect(thrown(() => resetGlobalSetting(srv, "grouping", "X")).detail.kind).toBe("forbidden");
  expect(thrown(() => setProjectSetting(db, "grouping", false, "M")).detail.kind).toBe("forbidden");
  setProjectSetting(db, "grouping", false, "A");
  expect(thrown(() => resetProjectSetting(db, "grouping", "M")).detail.kind).toBe("forbidden");
  expect(rowOf(db, "grouping")).toMatchObject({ value: false, source: "project" });
  // A disabled owner is no owner.
  write(srv, (c) => c.query("UPDATE accounts SET disabled_at=9 WHERE id='O'").run());
  expect(isServerOwner(srv, "O")).toBe(false);
});

test("the server's owner is the recorded setup account, whatever the clock said at sign-up", () => {
  const srv = serverDb();
  write(srv, (c) => {
    insertAccount(c, { ...account("O", "olga"), created_at: 100 });
    // A later sign-up after the clock went back has an earlier time.
    insertAccount(c, { ...account("X", "xena"), created_at: 1 });
  });
  expect([isServerOwner(srv, "O"), isServerOwner(srv, "X")]).toEqual([true, false]);
  expect(thrown(() => setGlobalSetting(srv, "grouping", false, "X", 5)).detail.kind).toBe(
    "forbidden",
  );
  // The record of the setup wins over the order of the rows, and stays.
  write(srv, (c) => recordServerOwnerTx(c, "X"));
  write(srv, (c) => recordServerOwnerTx(c, "O"));
  expect([isServerOwner(srv, "O"), isServerOwner(srv, "X")]).toEqual([false, true]);
  setGlobalSetting(srv, "grouping", false, "X", 5);
  expect(globalSettings(srv).grouping).toBe(false);
});

test("the migration records the first account of a server set up before it as its owner", () => {
  const v9 = SERVER.find(([v]) => v === 9)?.[1];
  if (v9 === undefined) throw new Error("no server migration 9");
  const c = new Database(":memory:");
  c.run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT");
  c.run("CREATE TABLE accounts (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL) STRICT");
  c.run("INSERT INTO accounts VALUES ('O', 100), ('X', 1)");
  c.run(v9);
  expect(c.query("SELECT value FROM meta WHERE key='server_owner'").get()).toEqual({ value: "O" });
});

test("the fix rounds are the escalation setting less one, read and written as its override", () => {
  const srv = server();
  const db = project(srv);
  expect([workMaxFixRounds(db), workDefaultFixRounds(db)]).toEqual([2, 2]);
  setGlobalSetting(srv, ESC, 5, "O", 5);
  expect([workMaxFixRounds(db), workDefaultFixRounds(db)]).toEqual([4, 4]);
  expect(workSetMaxFixRounds(db, 1, "A")).toBe(1);
  expect(rowOf(db, ESC)).toMatchObject({ value: 2, source: "project", global: 5 });
  expect(read(db, limitTx)).toBe(1);
  expect(thrown(() => workSetMaxFixRounds(db, 10, "A")).detail.kind).toBe("work_rule");
  expect(thrown(() => workSetMaxFixRounds(db, -1, "A")).detail.kind).toBe("work_rule");
  expect(thrown(() => workSetMaxFixRounds(db, 1.5, "A")).detail.kind).toBe("work_rule");
  // The ends of the range round-trip: what is read can be written back.
  expect([MIN_FIX_ROUNDS, MAX_FIX_ROUNDS]).toEqual([0, 9]);
  for (const n of [MIN_FIX_ROUNDS, MAX_FIX_ROUNDS]) {
    setProjectSetting(db, ESC, n + 1, "A");
    expect(workMaxFixRounds(db)).toBe(n);
    expect(workSetMaxFixRounds(db, workMaxFixRounds(db), "A")).toBe(n);
  }
  expect(thrown(() => workSetMaxFixRounds(db, 2, "M")).detail.kind).toBe("forbidden");
  resetProjectSetting(db, ESC, "A");
  expect(workMaxFixRounds(db)).toBe(4);
});

test("a stored value that is no longer valid falls back to the layer below", () => {
  const srv = server();
  const db = project(srv);
  write(srv, (c) =>
    c.query("INSERT INTO settings VALUES ('group_max_issues', '\"many\"', 1, 'O')").run(),
  );
  write(db, (c) => c.query("INSERT INTO settings VALUES ('grouping', 'not json', 1, 'A')").run());
  expect(globalSettings(srv).group_max_issues).toBe(6);
  expect(rowOf(db, "grouping")).toMatchObject({ value: true, source: "global" });
  expect(read(db, (c) => effectiveTx(c, "group_max_issues"))).toBe(6);
});

test("the migration turns a project's fix rounds into its escalation override", () => {
  const v98 = PROJECT.find(([v]) => v === 98)?.[1];
  if (v98 === undefined) throw new Error("no migration 98");
  for (const [stored, want] of [
    ["1", "2"],
    ["4", "5"],
    ["004", "5"],
    ["+3", "4"],
    ["+0005", "6"],
    ["0", null],
    ["-4", null],
    ["9", null],
    ["06", null],
    ["x", null],
    ["", null],
    ["4 ", null],
    ["+", null],
    ["4.0", null],
  ] as const) {
    const c = new Database(":memory:");
    c.run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT");
    c.query("INSERT INTO meta VALUES ('work.max_fix_rounds', ?1)").run(stored);
    c.run(v98);
    const got = c
      .query<{ value: string }, []>(
        "SELECT value FROM settings WHERE key='review_failures_before_escalation'",
      )
      .get();
    expect(got?.value ?? null).toBe(want);
    expect(c.query("SELECT 1 FROM meta WHERE key='work.max_fix_rounds'").get()).toBeNull();
  }
});
