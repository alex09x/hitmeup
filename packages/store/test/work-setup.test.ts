/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What is set before a Run, and how board lines count (hitmeup-store
// tests/work_setup.rs): only a person who administers the project sets what
// runs, checked in the write itself; one action on the board counts once
// against its sender's rate, however many lines it writes.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { close, open } from "../src/conn.ts";
import { currentVersion, run } from "../src/migrate.ts";
import { openProject } from "../src/project/index.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import {
  workAllowRunner,
  workProfile,
  workProfiles,
  workRepos,
  workRevokeRunner,
  workSetProfile,
  workSetRepo,
} from "../src/project/work-setup.ts";
import { workMoveTicket, workNewTicket } from "../src/project/work-tickets.ts";
import { PROJECT } from "../src/schema/index.ts";
import { ALL, lineIn, move, newBoard } from "./board-support.ts";
import { tempDir, thrown } from "./support.ts";

test("a mode migration preserves historical runs and records new runs as plain", () => {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE work_runs(id INTEGER PRIMARY KEY,mode TEXT NOT NULL CHECK(mode IN ('isolated','unconfined')));
        CREATE TABLE work_runners(id INTEGER PRIMARY KEY,mode TEXT NOT NULL CHECK(mode IN ('isolated','unconfined')));
        INSERT INTO work_runs VALUES(1,'isolated'),(2,'unconfined');
        INSERT INTO work_runners VALUES(1,'isolated');`);
  const plain = PROJECT.find(([v]) => v === 74)?.[1];
  if (plain === undefined) throw new Error("no migration 74");
  db.run(plain);
  db.run("INSERT INTO work_runs(id) VALUES(3)");
  const modes = db
    .query<{ m: string }, []>("SELECT group_concat(mode,',' ORDER BY id) AS m FROM work_runs")
    .get()?.m;
  expect(modes).toBe("isolated,unconfined,plain");
  expect(
    db.query<{ n: number }, []>("SELECT count(*) AS n FROM work_runners WHERE id=1").get()?.n,
  ).toBe(1);
  expect(() => db.query("SELECT mode FROM work_runners")).toThrow();
});

const AUTHOR = { name: "Test Owner", email: "owner@example.org" };

test("opening a v109 project preserves its profile and digest and defaults full_only", () => {
  const path = join(tempDir(), "project.db");
  const checks = '[["true"]]';
  const legacyDigest = "85bdda0f69914abeb92f9054bc777a8e52ba68002f2dc348b22e731ba595ee86";
  const before = open(path);
  try {
    run(
      before,
      path,
      PROJECT.filter(([version]) => version <= 109),
    );
    expect(currentVersion(before)).toBe(109);
    before.run(`INSERT INTO meta(key, value) VALUES ('project_id', 'P');
      INSERT INTO principals(id, name, kind, role, created_at)
      VALUES ('O', 'olga', 'human', 'owner', 1);
      INSERT INTO work_repos(name, url, base, set_by, set_at)
      VALUES ('web', '/srv/web.git', 'main', 'O', 2);`);
    before.run(
      `INSERT INTO work_profiles(name, rev, repo, checks, timeout_s, sha256, set_by, set_at)
       VALUES ('web', 1, 'web', ?1, 60, ?2, 'O', 3)`,
      [checks, legacyDigest],
    );
  } finally {
    before.close();
  }
  const db = openProject(path, "P");
  try {
    expect(currentVersion(db.writer)).toBeGreaterThanOrEqual(110);
    expect(workProfile(db, "web", 1)).toMatchObject({
      checks,
      full_only: [],
      sha256: legacyDigest,
    });
    const marked = workSetProfile(db, "web", "web", checks, 60, "O", 4, [0]);
    expect(marked).toMatchObject({
      rev: 2,
      full_only: [0],
      sha256: "8dcd8e921f836d4a54d24703bf4628f80c413d29c439e2bbc784348aded6ba51",
    });
    expect(workProfile(db, "web", null)).toEqual(marked);
    expect(workProfiles(db)).toEqual([marked]);
    expect(workSetProfile(db, "web", "web", checks, 60, "O", 5).full_only).toEqual([]);
    expect(workProfile(db, "web", 2)).toEqual(marked);
    expect(workProfile(db, "web", 1)?.full_only).toEqual([]);
  } finally {
    close(db);
  }
});

test("only a person who administers the project sets what runs", () => {
  const b = newBoard();
  // alex is a plain member of the project: the store itself refuses,
  // whatever a route checked before.
  const no = (f: () => unknown) => expect(thrown(f).detail.kind).toBe("forbidden");
  no(() => workSetRepo(b.db, "web", "/srv/web.git", "main", AUTHOR, "A", 10));
  no(() => workSetProfile(b.db, "web", "web", '[["true"]]', 60, "A", 10));
  no(() => workAllowRunner(b.db, "A", "D1", null, "A", 10));
  no(() => workRevokeRunner(b.db, "A", "D1", "A", [], 0, 10));
  expect(workRepos(b.db)).toEqual([]);
  // An owner sets them.
  insertPrincipal(b.db, {
    id: "O",
    name: "olga",
    kind: "human",
    account_id: "acc-O",
    role: "owner",
    audit: false,
    about: null,
    created_at: 1,
    paused_at: null,
    removed_at: null,
    roles: [],
  });
  const repo = workSetRepo(b.db, "web", "/srv/web.git", "main", AUTHOR, "O", 11);
  expect([repo.url, repo.base]).toEqual(["/srv/web.git", "main"]);
  const one = workSetProfile(b.db, "web", "web", '[["true"]]', 60, "O", 12);
  const two = workSetProfile(b.db, "web", "web", '[["true"],["false"]]', 60, "O", 13);
  expect([one.rev, two.rev]).toEqual([1, 2]);
  // Other commands, another digest.
  expect(one.sha256).not.toBe(two.sha256);
  // A profile is for a repository that is bound.
  expect(
    thrown(() => workSetProfile(b.db, "api", "none", '[["true"]]', 60, "O", 14)).detail.kind,
  ).toBe("not_found");
});

test("one action on the board counts once against the sender's rate", () => {
  const b = newBoard();
  // Four actions of alex so far, one line each.
  const r = b.building("R1", "site");
  // A Ticket: its own line, and one more line in the Request's thread,
  // marked as part of the same action.
  const [now, line] = b.tick();
  const fresh = {
    id: "T1",
    request_id: r.id,
    n: r.next_ticket,
    title: "Write the page",
    text: "",
    criteria: "[]",
    profile: null,
    blocked_by: [],
  };
  const parent = lineIn(ALL, `${line}-p`, r.thread_id, now);
  parent.msg.selectors = '{"chat":"#all","work":true,"more":true}';
  const made = workNewTicket(
    b.db,
    fresh,
    r.rev,
    b.by(now),
    lineIn(ALL, line, line, now),
    parent,
    null,
  );
  if (!("done" in made)) throw new Error("replayed");
  const t = made.done;
  // Five actions, six lines: the sixth line is not counted.
  const go = (rate: number) => {
    const [at, id] = b.tick();
    const p = lineIn(ALL, id, t.thread_id, at);
    p.limits.sender_rate = rate;
    return workMoveTicket(b.db, t.id, t.rev, move({ to: "running", holder: "A" }), b.by(at), p);
  };
  // A Ticket made in a building Request is Ready at once.
  expect(t.state).toBe("ready");
  // Five count.
  expect(thrown(() => go(5)).detail.kind).toBe("rate_limited");
  // And only five.
  expect(go(6).state).toBe("running");
});
