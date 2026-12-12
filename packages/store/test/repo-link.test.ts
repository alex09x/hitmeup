/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The GitHub link, the folder and the landing mode of a repository binding
// (v092), and the landing mode of a Queue entry: a file written before the
// migration opens with its rows unchanged, a binding with no link reads and
// writes as before, and an entry's effective mode is its own or else its
// project's.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { GITHUB_LINK_ERROR, LANDING_ERROR } from "@hitmeup/proto";
import { open } from "../src/conn.ts";
import { run } from "../src/migrate.ts";
import { closeProject, openProject, type ProjectDb } from "../src/project/index.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import {
  queueEffectiveLanding,
  queueOwnLanding,
  queueSetLanding,
} from "../src/project/queue-landing.ts";
import {
  type RepoLinkState,
  workRepoLink,
  workSetRepoLink,
} from "../src/project/work-repo-link.ts";
import { workRepo, workRepos, workSetRepo } from "../src/project/work-setup.ts";
import { provisionWorkerTeam } from "../src/project/worker-team.ts";
import { PROJECT } from "../src/schema/index.ts";
import { tempDir, thrown } from "./support.ts";
import { human, input, recipes, sql, teamDb } from "./worker-team-support.ts";

const AUTHOR = { name: "Test Owner", email: "owner@example.org" };
const LINK = "https://github.com/example/widget";
const OLD_REPO = "name, url, base, set_by, set_at, author_name, author_email";
/** The issue settings of a binding that never had any. */
const NO_ISSUES = { issues_intake: false, trusted_authors: [], issues_auto: false };

/** A project with a binding `app` and a queue entry for each of the phases named. */
function board(...phases: string[]): { db: ProjectDb; ids: number[] } {
  const db = teamDb();
  workSetRepo(db, "app", "https://example.org/app.git", "main", AUTHOR, "owner", 1);
  const ids = phases.map((phase, i) =>
    sql(db, (c) => {
      c.query(
        `INSERT INTO work_queue(ticket_id,accepted_rev,candidate_id,repo,url,branch,phase)
           VALUES (?1,1,?2,'APP','https://example.org/app.git',?3,?4)`,
      ).run(`T${i}`, `R${i}`, `main${i}`, phase);
      return c.query<{ id: number }, []>("SELECT max(id) AS id FROM work_queue").get()?.id ?? 0;
    }),
  );
  return { db, ids };
}

test("a database written before the migration opens and migrates without losing rows", () => {
  const path = join(tempDir(), "old.db");
  const c = open(path);
  run(
    c,
    path,
    PROJECT.filter((m) => m[0] < 92),
  );
  c.close();
  const raw = new Database(path);
  raw.run(`
    INSERT INTO meta(key,value) VALUES('project_id','P');
    INSERT INTO principals(id,name,kind,account_id,role,created_at)
      VALUES('A','nora','human','ACCOUNT','owner',1);
    INSERT INTO work_repos(name,url,base,set_by,set_at,author_name,author_email)
      VALUES ('web','https://example.org/web.git','main','A',5,'Wren Vale','wren@example.org'),
             ('api','/srv/api.git','trunk','A',6,NULL,NULL);
    INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,updated_at)
      VALUES ('Q','q','request','inbox','C','TH','A',1,1);
    INSERT INTO work_tickets(id,request_id,n,title,state,thread_id,created_by,created_at,updated_at)
      VALUES ('T1','Q',1,'one','ready','TH','A',1,1),
             ('T2','Q',2,'two','ready','TH','A',1,1);
    INSERT INTO work_runs(id,ticket_id,purpose,fence,agent_id,session_id,device_id,ticket_rev,
        criteria_rev,repo,repo_url,base,profile,profile_rev,state,lease_until,claim_key,created_at)
      VALUES ('R1','T1','build',1,'A','S','D',1,1,'web','https://example.org/web.git','main','p',1,'done',0,'k1',1),
             ('R2','T2','build',1,'A','S','D',1,1,'api','/srv/api.git','trunk','p',1,'done',0,'k2',1);
    INSERT INTO work_queue(ticket_id,accepted_rev,candidate_id,repo,url,branch,phase)
      VALUES ('T1',1,'R1','web','https://example.org/web.git','main','waiting'),
             ('T2',2,'R2','api','/srv/api.git','trunk','done');`);
  const repos = (d: Database) => d.query(`SELECT ${OLD_REPO} FROM work_repos ORDER BY name`).all();
  const queue = (d: Database) =>
    d
      .query(
        "SELECT id,ticket_id,accepted_rev,candidate_id,repo,url,branch,phase,fence FROM work_queue ORDER BY id",
      )
      .all();
  const [reposBefore, queueBefore] = [repos(raw), queue(raw)];
  expect(reposBefore).toHaveLength(2);
  expect(raw.query("SELECT name FROM pragma_table_info('work_repos')").all()).not.toContainEqual({
    name: "github",
  });
  raw.close();

  closeProject(openProject(path));

  const after = new Database(path);
  expect(repos(after)).toEqual(reposBefore);
  expect(queue(after)).toEqual(queueBefore);
  expect(
    after.query("SELECT name,github,folder,landing FROM work_repos ORDER BY name").all(),
  ).toEqual([
    { name: "api", github: null, folder: null, landing: "direct" },
    { name: "web", github: null, folder: null, landing: "direct" },
  ]);
  expect(after.query("SELECT landing FROM work_queue ORDER BY id").all()).toEqual([
    { landing: null },
    { landing: null },
  ]);
  const version = after.query<{ value: string }, []>(
    "SELECT value FROM meta WHERE key='schema_version'",
  );
  expect(Number(version.get()?.value)).toBe(PROJECT[PROJECT.length - 1]?.[0] ?? 0);
  after.close();
});

test("the columns hold only the four modes", () => {
  const { db } = board("waiting");
  sql(db, (c) => {
    expect(() => c.run("UPDATE work_repos SET landing='merge'")).toThrow();
    expect(() => c.run("UPDATE work_repos SET landing=NULL")).toThrow();
    expect(() => c.run("UPDATE work_queue SET landing='merge'")).toThrow();
    c.run("UPDATE work_queue SET landing='pr_person'");
  });
});

test("a binding with no GitHub link reads and writes as before", () => {
  const db = teamDb();
  const set = workSetRepo(db, "app", "/srv/app.git", "main", AUTHOR, "owner", 3);
  expect(set).toEqual({
    name: "app",
    url: "/srv/app.git",
    base: "main",
    author: AUTHOR,
    set_by: "owner",
    set_at: 3,
  });
  expect(workRepo(db, "app")).toEqual(set);
  expect(workRepos(db)).toEqual([set]);
  expect(workRepoLink(db, "app")).toEqual({
    github: null,
    folder: null,
    landing: "direct",
    ...NO_ISSUES,
  });
  expect(workRepoLink(db, "nope")).toBeNull();
  // Changing the binding keeps what it was given.
  workSetRepoLink(db, "app", { github: LINK, folder: "~/w/app", landing: "pr_green" }, "owner", 4);
  const moved = workSetRepo(db, "app", "/srv/app2.git", "dev", AUTHOR, "owner", 5);
  expect(moved.url).toBe("/srv/app2.git");
  expect(workRepoLink(db, "app")).toEqual({
    github: LINK,
    folder: "~/w/app",
    landing: "pr_green",
    // Linked and with no list given: the owner of the repository is trusted.
    ...NO_ISSUES,
    trusted_authors: ["example"],
  });
});

test("the link is read and changed, checked, and only by an administrator", () => {
  const db = teamDb();
  workSetRepo(db, "app", "/srv/app.git", "main", AUTHOR, "owner", 1);
  // Names ignore case; the link becomes canonical.
  const set = workSetRepoLink(
    db,
    "APP",
    { github: `${LINK}.git/`, folder: "/srv/a/w/app" },
    "owner",
    7,
  );
  expect(set).toEqual({
    github: LINK,
    folder: "/srv/a/w/app",
    landing: "direct",
    ...NO_ISSUES,
    trusted_authors: ["example"],
  });
  expect(workRepo(db, "app")?.set_at).toBe(7);
  // A field left out stays; null clears the link and the folder and resets the mode.
  expect(workSetRepoLink(db, "app", { landing: "branch" }, "owner", 8)).toEqual({
    ...set,
    landing: "branch",
  });
  expect(workSetRepoLink(db, "app", { github: null }, "owner", 9)).toEqual({
    github: null,
    folder: "/srv/a/w/app",
    landing: "branch",
    ...NO_ISSUES,
  });
  expect(workSetRepoLink(db, "app", { folder: null, landing: null }, "owner", 10)).toEqual({
    github: null,
    folder: null,
    landing: "direct",
    ...NO_ISSUES,
  });
  // Nothing changed: nothing written.
  workSetRepoLink(db, "app", {}, "owner", 11);
  expect(workRepo(db, "app")?.set_at).toBe(10);

  const why = (change: object) => {
    const e = thrown(() => workSetRepoLink(db, "app", change as never, "owner", 12));
    return e.detail.kind === "work_rule" ? e.detail.message : e.detail.kind;
  };
  expect(why({ github: "https://gitlab.com/o/n" })).toBe(GITHUB_LINK_ERROR);
  expect(why({ folder: "relative/path" })).toContain("absolute path");
  expect(why({ landing: "merge" })).toBe(LANDING_ERROR);
  expect(workRepoLink(db, "app")).toEqual({
    github: null,
    folder: null,
    landing: "direct",
    ...NO_ISSUES,
  });

  expect(
    thrown(() => workSetRepoLink(db, "nope", { landing: "branch" }, "owner", 12)).detail.kind,
  ).toBe("not_found");
  insertPrincipal(db, human("member", "acc-m", "member"));
  expect(
    thrown(() => workSetRepoLink(db, "app", { landing: "branch" }, "member", 12)).detail.kind,
  ).toBe("forbidden");
  expect(workRepoLink(db, "app")?.landing).toBe("direct");
});

test("a worker team saves and keeps the link of its repository", () => {
  const db = teamDb();
  const rs = recipes();
  provisionWorkerTeam(
    db,
    { ...input(rs), link: { github: `${LINK}.git`, folder: "~/w/app", landing: "pr_person" } },
    10,
  );
  const link: RepoLinkState = {
    github: LINK,
    folder: "~/w/app",
    landing: "pr_person",
    ...NO_ISSUES,
    trusted_authors: ["example"],
  };
  expect(workRepoLink(db, "app")).toEqual(link);
  // A save that names no link keeps it; one that names a field changes that field.
  provisionWorkerTeam(db, input(rs), 20);
  expect(workRepoLink(db, "app")).toEqual(link);
  provisionWorkerTeam(db, { ...input(rs), link: { landing: "pr_green" } }, 30);
  expect(workRepoLink(db, "app")).toEqual({ ...link, landing: "pr_green" });
  expect(
    thrown(() => provisionWorkerTeam(db, { ...input(rs), link: { github: "nope" } }, 40)).detail
      .kind,
  ).toBe("work_rule");
});

test("an entry's effective mode is its own, or else its project's", () => {
  const { db, ids } = board("waiting", "waiting");
  const [a, b] = ids as [number, number];
  // Nothing chosen anywhere: direct push.
  expect(queueOwnLanding(db, a)).toBeNull();
  expect(queueEffectiveLanding(db, a)).toBe("direct");
  // The project's mode applies to an entry that chose none, as soon as it is set.
  workSetRepoLink(db, "app", { landing: "pr_green" }, "owner", 5);
  expect(queueEffectiveLanding(db, a)).toBe("pr_green");
  expect(queueEffectiveLanding(db, b)).toBe("pr_green");
  // A Ticket's own choice wins, whatever the project says now or later.
  expect(queueSetLanding(db, a, "branch")).toBe("branch");
  expect(queueOwnLanding(db, a)).toBe("branch");
  expect(queueEffectiveLanding(db, a)).toBe("branch");
  workSetRepoLink(db, "app", { landing: "pr_person" }, "owner", 6);
  expect(queueEffectiveLanding(db, a)).toBe("branch");
  expect(queueEffectiveLanding(db, b)).toBe("pr_person");
  // It may even choose direct push when the project says otherwise.
  expect(queueSetLanding(db, b, "direct")).toBe("direct");
  expect(queueOwnLanding(db, b)).toBe("direct");
  // Taking the choice back gives the project's mode again.
  expect(queueSetLanding(db, a, null)).toBe("pr_person");
  expect(queueOwnLanding(db, a)).toBeNull();
});

test("an entry of a binding that is gone lands by direct push; an unknown entry has no mode", () => {
  const { db, ids } = board("waiting");
  const [a] = ids as [number];
  sql(db, (c) => c.run("UPDATE work_queue SET repo='gone'"));
  expect(queueEffectiveLanding(db, a)).toBe("direct");
  expect(queueEffectiveLanding(db, 999)).toBeNull();
  expect(queueOwnLanding(db, 999)).toBeNull();
  expect(thrown(() => queueSetLanding(db, 999, "branch")).detail.kind).toBe("not_found");
});

test("the mode of an entry is checked, and fixed once the landing has begun", () => {
  const { db, ids } = board("checking", "landing", "unknown", "done", "retired");
  const [checking, ...begun] = ids as [number, ...number[]];
  const bad = thrown(() => queueSetLanding(db, checking, "merge" as never));
  expect(bad.detail).toEqual({ kind: "work_rule", message: LANDING_ERROR });
  expect(queueSetLanding(db, checking, "pr_green")).toBe("pr_green");
  for (const id of begun) {
    expect(thrown(() => queueSetLanding(db, id, "branch")).detail.kind).toBe("work_rule");
    expect(queueOwnLanding(db, id)).toBeNull();
    // Saying what it already has changes nothing and is not refused.
    expect(queueSetLanding(db, id, null)).toBe("direct");
  }
});
