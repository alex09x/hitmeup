/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The deploy journal: which deploys are due by the rule's trigger, the claim
// that checks the CI state of the commit, the journal list, and the table's
// migration.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { deploy } from "@hitmeup/proto";
import { write } from "../src/conn.ts";
import { StoreError } from "../src/error.ts";
import { ciBaseReport } from "../src/project/ci-base.ts";
import { claimDeploy, type Deploy, deploysDue, listDeploys } from "../src/project/deploys.ts";
import { closeProject, openProject, setClock } from "../src/project/index.ts";
import { createGroupsTx } from "../src/project/request-groups-write.ts";
import { resetProjectSetting, setProjectSetting } from "../src/project/settings.ts";
import { newBoard } from "./board-support.ts";
import { projectBelow } from "./migrate-support.ts";

const sha = (c: string) => c.repeat(40);
const MIN = 60_000;
const START = 10_000_000;
// A harmless command: the test process's own executable.
const CMD = [process.execPath, "-e", "0"];

type RuleIn = Pick<deploy.DeployRule, "trigger"> & Partial<deploy.DeployRule>;

/** A project with repository `web`, an owner, a clock the test moves, and a deploy rule when `rule` is given. */
function world(rule: RuleIn | null) {
  const b = newBoard();
  const clock = { t: START };
  setClock(b.db, () => clock.t);
  write(b.db, (c) => {
    c.run(
      "INSERT INTO work_repos(name, url, base, set_by, set_at) VALUES ('web', 'u', 'main', 'A', 1)",
    );
    c.run(
      "INSERT INTO principals(id, name, kind, account_id, role, created_at) VALUES ('OWN', 'owner', 'human', 'acc', 'owner', 1)",
    );
  });
  const setRule = (r: RuleIn) =>
    setProjectSetting(b.db, "deploy_rule", { deploy: CMD, ...r }, "OWN");
  if (rule !== null) setRule(rule);
  const ci = (state: "green" | "red", head: string) =>
    ciBaseReport(
      b.db,
      {
        repo: "web",
        branch: "main",
        state,
        head_sha: sha(head),
        run_url: null,
        excerpt: null,
        first_red_sha: null,
        last_green_sha: null,
      },
      b.by(clock.t),
      { open: null, close: null },
    );
  /** The deploy `d` ends as deployed, as the worker's end will do. */
  const deployed = (d: Deploy) =>
    write(b.db, (c) =>
      c.query("UPDATE deploys SET state='deployed', finished_at=?2 WHERE id=?1").run(d.id, clock.t),
    );
  /** A group of the repository whose release finished at the clock's time. */
  const released = (code: string) => {
    const [r1, r2] = [`${code}a`, `${code}b`];
    for (const r of [r1, r2]) b.ticket(`T-${r}`, b.building(`R-${r}`, r).id);
    write(b.db, (c) => {
      createGroupsTx(c, null, [{ requests: [r1, r2], reason: "Together." }], "A", 50);
      c.run("UPDATE request_groups SET state='done', released_at=?2 WHERE code=?1", [
        code,
        clock.t,
      ]);
    });
  };
  return { b, clock, setRule, ci, deployed, released };
}

const one = (ds: Deploy[]): Deploy => {
  expect(ds).toHaveLength(1);
  return ds[0] as Deploy;
};

test("c1: a landing rule makes a green head not yet deployed one due deploy, once", () => {
  const w = world({ trigger: "landing" });
  // Nothing reported yet, and a red head, are not due.
  expect(deploysDue(w.b.db)).toEqual([]);
  w.ci("red", "a");
  expect(deploysDue(w.b.db)).toEqual([]);
  w.ci("green", "a");
  const d = one(deploysDue(w.b.db));
  expect(d).toMatchObject({
    repo: "web",
    commit_sha: sha("a"),
    trigger_kind: "landing",
    state: "waiting",
    created_at: START,
    claimed_by: null,
  });
  // The same commit is not due twice: the open deploy is the only one, before and after a claim.
  expect(one(deploysDue(w.b.db)).id).toBe(d.id);
  expect(claimDeploy(w.b.db, d.id, "worker").applied).toBe(true);
  expect(deploysDue(w.b.db)).toEqual([]);
  // Once deployed, the same commit is never due again; a new green head is.
  w.deployed(d);
  expect(deploysDue(w.b.db)).toEqual([]);
  w.ci("green", "b");
  expect(one(deploysDue(w.b.db))).toMatchObject({ commit_sha: sha("b"), state: "waiting" });
  expect(listDeploys(w.b.db)).toHaveLength(2);
});

test("c1: a project without a rule has nothing due, and a rule that is reset stops new deploys", () => {
  const w = world(null);
  w.ci("green", "a");
  expect(deploysDue(w.b.db)).toEqual([]);
  expect(listDeploys(w.b.db)).toEqual([]);
  w.setRule({ trigger: "landing" });
  expect(deploysDue(w.b.db)).toHaveLength(1);
  w.deployed(one(deploysDue(w.b.db)));
  resetProjectSetting(w.b.db, "deploy_rule", "OWN");
  w.ci("green", "b");
  expect(deploysDue(w.b.db)).toEqual([]);
});

test("a rule that names a repository other than the one reporting has nothing due", () => {
  const w = world({ trigger: "landing", repo: "api" });
  w.ci("green", "a");
  expect(deploysDue(w.b.db)).toEqual([]);
});

test("c2: a group_release rule makes a deploy due only after a group release finished", () => {
  const w = world({ trigger: "group_release" });
  w.ci("green", "a");
  // A green head alone is not enough.
  expect(deploysDue(w.b.db)).toEqual([]);
  w.clock.t += MIN;
  w.released("g1");
  const d = one(deploysDue(w.b.db));
  expect(d).toMatchObject({ trigger_kind: "group_release", commit_sha: sha("a") });
  claimDeploy(w.b.db, d.id, "worker");
  w.clock.t += MIN;
  w.deployed(d);
  // The release is deployed: a new head without a new release is not due; a new release is.
  w.ci("green", "b");
  expect(deploysDue(w.b.db)).toEqual([]);
  w.clock.t += MIN;
  w.released("g2");
  expect(one(deploysDue(w.b.db))).toMatchObject({ commit_sha: sha("b") });
});

test("c2: a group that ended as merged, with no release, does not make a deploy due", () => {
  const w = world({ trigger: "group_release" });
  w.ci("green", "a");
  w.released("g1");
  write(w.b.db, (c) => c.run("UPDATE request_groups SET released_at=NULL"));
  expect(deploysDue(w.b.db)).toEqual([]);
});

test("c2: a schedule rule makes a deploy due only once its interval has passed", () => {
  const w = world({ trigger: "schedule", schedule_minutes: 30 });
  w.ci("green", "a");
  // No deploy yet: the interval has passed.
  const first = one(deploysDue(w.b.db));
  expect(first.trigger_kind).toBe("schedule");
  claimDeploy(w.b.db, first.id, "worker");
  w.clock.t += MIN;
  w.deployed(first);
  expect(deploysDue(w.b.db)).toEqual([]);
  // A new commit, but the interval since the last deploy has not passed.
  w.ci("green", "b");
  w.clock.t += 28 * MIN;
  expect(deploysDue(w.b.db)).toEqual([]);
  w.clock.t += 2 * MIN;
  expect(one(deploysDue(w.b.db))).toMatchObject({ commit_sha: sha("b") });
});

test("a commit whose deploy failed is not due again until a new commit comes", () => {
  const w = world({ trigger: "landing" });
  w.ci("green", "a");
  const d = one(deploysDue(w.b.db));
  claimDeploy(w.b.db, d.id, "worker");
  write(w.b.db, (c) =>
    c.run("UPDATE deploys SET state='failed', reason='step failed', finished_at=1 WHERE id=?1", [
      d.id,
    ]),
  );
  expect(deploysDue(w.b.db)).toEqual([]);
  w.ci("green", "b");
  expect(one(deploysDue(w.b.db)).commit_sha).toBe(sha("b"));
});

test("c3: a claim with a red CI state records a refused row with the reason and runs nothing", () => {
  const w = world({ trigger: "landing" });
  w.ci("green", "a");
  const d = one(deploysDue(w.b.db));
  w.clock.t += MIN;
  w.ci("red", "a");
  const got = claimDeploy(w.b.db, d.id, "worker");
  expect(got.applied).toBe(false);
  expect(got.deploy).toMatchObject({
    id: d.id,
    state: "refused",
    started_at: null,
    finished_at: START + MIN,
  });
  expect(got.deploy.reason).toContain("red");
  expect(got.deploy.reason).toContain(sha("a"));
  expect(listDeploys(w.b.db)[0]).toMatchObject({ id: d.id, state: "refused" });
  // The refused deploy is not handed out later, and a red base is not written again at each poll.
  expect(claimDeploy(w.b.db, d.id, "worker").applied).toBe(false);
  expect(deploysDue(w.b.db)).toEqual([]);
  expect(listDeploys(w.b.db)).toHaveLength(1);
});

test("c3: a claim with no CI state, or none for that commit, is refused as unknown and retried later", () => {
  const w = world({ trigger: "schedule", schedule_minutes: 1 });
  w.ci("green", "a");
  const d = one(deploysDue(w.b.db));
  write(w.b.db, (c) => c.run("DELETE FROM ci_base"));
  const none = claimDeploy(w.b.db, d.id, "worker");
  expect(none.applied).toBe(false);
  expect(none.deploy.state).toBe("refused");
  expect(none.deploy.reason).toContain("unknown");

  // The watcher reports again at the same head: the refused commit is due again once CI changed.
  w.clock.t += MIN;
  w.ci("green", "a");
  const again = one(deploysDue(w.b.db));
  expect(again.id).not.toBe(d.id);
  w.ci("green", "b");
  const other = claimDeploy(w.b.db, again.id, "worker");
  expect(other.applied).toBe(false);
  expect(other.deploy.reason).toContain(sha("b"));
  expect(other.deploy.reason).toContain("unknown");
  expect(listDeploys(w.b.db).map((x) => x.state)).toEqual(["refused", "refused"]);
});

test("c4: a claim with a green CI state moves the deploy to running, and a second claim is refused", () => {
  const w = world({ trigger: "landing" });
  w.ci("green", "a");
  const d = one(deploysDue(w.b.db));
  w.clock.t += MIN;
  const got = claimDeploy(w.b.db, d.id, "worker-1");
  expect(got.applied).toBe(true);
  expect(got.deploy).toMatchObject({
    id: d.id,
    state: "running",
    claimed_by: "worker-1",
    started_at: START + MIN,
    finished_at: null,
    reason: null,
  });
  const second = claimDeploy(w.b.db, d.id, "worker-2");
  expect(second.applied).toBe(false);
  expect(second.deploy).toMatchObject({ state: "running", claimed_by: "worker-1" });
  expect(() => claimDeploy(w.b.db, "missing", "worker-1")).toThrow(StoreError);
});

test("a claim goes ahead on a green stand report at the commit and is refused on a red one", () => {
  const w = world({ trigger: "landing" });
  const stand = (state: "green" | "red", head: string) =>
    ciBaseReport(
      w.b.db,
      {
        repo: "web",
        branch: "main",
        state,
        head_sha: sha(head),
        run_url: state === "red" ? "/v1/projects/shop/ci/base/web/log" : null,
        excerpt: state === "red" ? "FAIL one test" : null,
        first_red_sha: null,
        last_green_sha: null,
        source: "stand",
        log: "full log",
      },
      w.b.by(w.clock.t),
      { open: null, close: null },
    );
  stand("green", "a");
  const d = one(deploysDue(w.b.db));
  const got = claimDeploy(w.b.db, d.id, "worker");
  expect(got.applied).toBe(true);
  expect(got.deploy).toMatchObject({ id: d.id, state: "running", claimed_by: "worker" });
  w.deployed(d);

  stand("green", "b");
  const e = one(deploysDue(w.b.db));
  w.clock.t += MIN;
  stand("red", "b");
  const refused = claimDeploy(w.b.db, e.id, "worker");
  expect(refused.applied).toBe(false);
  expect(refused.deploy).toMatchObject({ id: e.id, state: "refused", started_at: null });
  expect(refused.deploy.reason).toContain("red");
  expect(refused.deploy.reason).toContain(sha("b"));
});

test("a claim after the rule was removed is refused", () => {
  const w = world({ trigger: "landing" });
  w.ci("green", "a");
  const d = one(deploysDue(w.b.db));
  resetProjectSetting(w.b.db, "deploy_rule", "OWN");
  const got = claimDeploy(w.b.db, d.id, "worker");
  expect(got.applied).toBe(false);
  expect(got.deploy).toMatchObject({
    state: "refused",
    reason: "The project has no deploy rule any more.",
  });
});

test("the journal lists newest first and keeps to its limit", () => {
  const w = world({ trigger: "landing" });
  for (const head of ["a", "b", "c"]) {
    w.clock.t += MIN;
    w.ci("green", head);
    w.deployed(one(deploysDue(w.b.db)));
  }
  expect(listDeploys(w.b.db).map((d) => d.commit_sha)).toEqual([sha("c"), sha("b"), sha("a")]);
  expect(listDeploys(w.b.db, 2).map((d) => d.commit_sha)).toEqual([sha("c"), sha("b")]);
  expect(listDeploys(w.b.db, 0)).toHaveLength(1);
});

test("c5: the deploy table is made on a fresh database and on one at v112 without touching rows", () => {
  const fresh = projectBelow(Number.MAX_SAFE_INTEGER);
  const raw0 = new Database(fresh);
  expect(raw0.query("SELECT count(*) AS n FROM deploys").get()).toEqual({ n: 0 });
  raw0.close();

  const path = projectBelow(113, (c) => {
    c.run(`
      INSERT INTO principals(id,name,kind,account_id,role,created_at)
        VALUES('A','alex','human','ACCOUNT','owner',1);
      INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
        VALUES('R','site','Site','building','P','RMSG','A',1,1);`);
  });
  const dump = (db: Database) =>
    ["principals", "work_requests"].map((t) => db.query(`SELECT * FROM ${t} ORDER BY 1`).all());
  const before = new Database(path);
  expect(before.query("SELECT value FROM meta WHERE key='schema_version'").get()).toEqual({
    value: "112",
  });
  expect(before.query("SELECT name FROM sqlite_master WHERE name='deploys'").get()).toBeNull();
  const kept = dump(before);
  before.close();

  closeProject(openProject(path));
  const raw = new Database(path);
  expect(dump(raw)).toEqual(kept);
  expect(raw.query("SELECT count(*) AS n FROM deploys").get()).toEqual({ n: 0 });
  // One open deploy per repository; the state and the trigger are from their lists.
  const row = (id: string, repo: string, state: string, trigger = "landing") =>
    raw.run(
      `INSERT INTO deploys(id,repo,commit_sha,trigger_kind,state,created_at) VALUES (?1,?2,'c',?4,?3,1)`,
      [id, repo, state, trigger],
    );
  row("D1", "web", "waiting");
  expect(() => row("D2", "web", "running")).toThrow();
  expect(() => row("D3", "web", "paused")).toThrow();
  expect(() => row("D4", "api", "waiting", "hourly")).toThrow();
  row("D5", "web", "refused");
  row("D6", "api", "waiting");
  raw.close();
});
