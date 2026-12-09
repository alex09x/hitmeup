/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// GitHub issues as Requests in the store (v096): the settings of a repository
// link, the issue a Request came from, its approval, and approve and reject.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { GITHUB_LOGIN_ERROR } from "@hitmeup/proto";
import { open } from "../src/conn.ts";
import { run } from "../src/migrate.ts";
import { closeProject, openProject } from "../src/project/index.ts";
import { message } from "../src/project/message-reads.ts";
import { insertPrincipal } from "../src/project/principals.ts";
import {
  type Post,
  type Request,
  workLog,
  workRequest,
  workRequests,
} from "../src/project/work.ts";
import {
  type NewIssueRequest,
  workApproveRequest,
  workRejectRequest,
  workRequestFromIssue,
} from "../src/project/work-issues.ts";
import { workSetRepoLink } from "../src/project/work-repo-link.ts";
import { workSetRepo } from "../src/project/work-setup.ts";
import { PROJECT } from "../src/schema/index.ts";
import { ALL, lineIn, newBoard } from "./board-support.ts";
import { tempDir, thrown } from "./support.ts";
import { sql } from "./worker-team-support.ts";

const LINK = "https://github.com/alex09x/app";
const AUTHOR = { name: "Test Owner", email: "owner@example.org" };

/** A project with its owner `O`, a repository `app` on GitHub and issue intake on. */
function issues(settings: object = {}) {
  const b = newBoard();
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
  workSetRepo(b.db, "app", "/srv/app.git", "main", AUTHOR, "O", 1);
  workSetRepoLink(b.db, "app", { github: LINK, issues_intake: true, ...settings }, "O", 2);
  let n = 0;
  return {
    ...b,
    /** The Request of issue `number` by `author`, as a call at a new time. */
    from(number: number, author: string, over: Partial<NewIssueRequest> = {}) {
      n += 1;
      const [now, line] = b.tick();
      const r: NewIssueRequest = {
        id: `R${n}`,
        code: `issue-${n}`,
        title: `Issue ${number}`,
        text: "Please add a page.",
        chat_id: ALL,
        binding: "app",
        number,
        url: `${LINK}/issues/${number}`,
        author,
        ...over,
      };
      return {
        out: () => workRequestFromIssue(b.db, r, b.by(now), lineIn(ALL, line, line, now)),
        line,
      };
    },
    /** A line written by owner `O`. */
    owner(): { now: number; post: Post } {
      const [now, line] = b.tick();
      const p = lineIn(ALL, line, line, now);
      return { now, post: { ...p, msg: { ...p.msg, sender_id: "O" } } };
    },
  };
}

const requestsOf = (db: Parameters<typeof workRequests>[0]) => workRequests(db, []);

test("a database written before the migration opens and migrates with its data", () => {
  const path = join(tempDir(), "old.db");
  const c = open(path);
  run(
    c,
    path,
    PROJECT.filter((m) => m[0] < 96),
  );
  c.close();
  const raw = new Database(path);
  raw.run(`
    INSERT INTO meta(key,value) VALUES('project_id','P');
    INSERT INTO principals(id,name,kind,account_id,role,created_at)
      VALUES('A','alex','human','ACCOUNT','owner',1);
    INSERT INTO work_repos(name,url,base,set_by,set_at,github,folder,landing)
      VALUES ('web','https://example.org/web.git','main','A',5,'https://github.com/o/web','/w/web','pr_green');
    INSERT INTO work_requests(id,code,title,text,state,chat_id,thread_id,created_by,created_at,updated_at)
      VALUES ('R1','site','Landing','A page.','building','P','M1','A',7,8);`);
  const OLD = `SELECT id,code,title,text,spec,spec_rev,accepted_spec_rev,state,cancel_pending,rev,
              chat_id,thread_id,next_ticket,origin,created_by,created_at,updated_at,created_seq
         FROM work_requests`;
  const before = raw.query(OLD).all();
  expect(before).toHaveLength(1);
  expect(raw.query("SELECT name FROM pragma_table_info('work_requests')").all()).not.toContainEqual(
    { name: "approval" },
  );
  raw.close();

  closeProject(openProject(path));

  const after = new Database(path);
  expect(after.query(OLD).all()).toEqual(before);
  expect(
    after
      .query(
        "SELECT issue_repo,issue_number,issue_url,issue_author,approval,auto FROM work_requests",
      )
      .all(),
  ).toEqual([
    {
      issue_repo: null,
      issue_number: null,
      issue_url: null,
      issue_author: null,
      approval: "none",
      auto: 0,
    },
  ]);
  expect(
    after
      .query(
        "SELECT github,folder,landing,issues_intake,trusted_authors,issues_auto FROM work_repos",
      )
      .all(),
  ).toEqual([
    {
      github: "https://github.com/o/web",
      folder: "/w/web",
      landing: "pr_green",
      issues_intake: 0,
      trusted_authors: null,
      issues_auto: 0,
    },
  ]);
  const version = after.query<{ value: string }, []>(
    "SELECT value FROM meta WHERE key='schema_version'",
  );
  expect(Number(version.get()?.value)).toBe(PROJECT[PROJECT.length - 1]?.[0] ?? 0);
  after.close();
});

test("the issue settings round-trip, in order, and an invalid one changes nothing", () => {
  const b = issues();
  // Linked, intake on, no list given: the owner of the repository is trusted.
  expect(workSetRepoLink(b.db, "app", {}, "O", 3)).toMatchObject({
    issues_intake: true,
    trusted_authors: ["alex09x"],
    issues_auto: false,
  });
  const set = workSetRepoLink(
    b.db,
    "app",
    { trusted_authors: ["Alex09x", "Bob", "bob", "dependabot[bot]"], issues_auto: true },
    "O",
    4,
  );
  expect(set).toMatchObject({
    issues_intake: true,
    trusted_authors: ["alex09x", "bob", "dependabot[bot]"],
    issues_auto: true,
  });
  // An empty list trusts nobody; null is the default again; a field left out stays.
  expect(workSetRepoLink(b.db, "app", { trusted_authors: [] }, "O", 5).trusted_authors).toEqual([]);
  expect(workSetRepoLink(b.db, "app", { issues_auto: false }, "O", 6)).toMatchObject({
    trusted_authors: [],
    issues_auto: false,
  });
  expect(workSetRepoLink(b.db, "app", { trusted_authors: null }, "O", 7).trusted_authors).toEqual([
    "alex09x",
  ]);
  const bad = thrown(() => workSetRepoLink(b.db, "app", { trusted_authors: ["a b"] }, "O", 8));
  expect(bad.detail).toEqual({ kind: "work_rule", message: GITHUB_LOGIN_ERROR });
  expect(workSetRepoLink(b.db, "app", {}, "O", 9).trusted_authors).toEqual(["alex09x"]);
  // Intake needs the link; clearing the link switches it off.
  expect(workSetRepoLink(b.db, "app", { github: null }, "O", 10)).toMatchObject({
    github: null,
    issues_intake: false,
    trusted_authors: [],
  });
  const refused = thrown(() => workSetRepoLink(b.db, "app", { issues_intake: true }, "O", 11));
  expect(refused.detail.kind).toBe("work_rule");
  // Only a person who owns or administers the project changes them.
  expect(
    thrown(() => workSetRepoLink(b.db, "app", { issues_auto: true }, "A", 12)).detail.kind,
  ).toBe("forbidden");
});

test("one issue is one Request: the same issue again returns the first and writes nothing", () => {
  const b = issues();
  const first = b.from(7, "alex09x");
  const made = first.out();
  expect(made.created).toBe(true);
  expect(made.request).toMatchObject({
    state: "inbox",
    rev: 1,
    issue_repo: "alex09x/app",
    issue_number: 7,
    issue_url: `${LINK}/issues/7`,
    issue_author: "alex09x",
  });
  const again = b.from(7, "alex09x", { id: "R-other", code: "other" });
  const seen = again.out();
  expect(seen).toEqual({ request: made.request, created: false });
  expect(requestsOf(b.db)).toHaveLength(1);
  expect(message(b.db, again.line)).toBeNull();
  expect(workLog(b.db, made.request.id)).toHaveLength(1);
  // Another issue is another Request.
  expect(b.from(8, "alex09x").out().created).toBe(true);
  expect(requestsOf(b.db)).toHaveLength(2);
});

test("the unique index refuses a second row for one issue", () => {
  const b = issues();
  b.from(7, "alex09x").out();
  const insert = (id: string, repo: string | null, n: number | null) =>
    sql(b.db, (c) =>
      c
        .query(
          `INSERT INTO work_requests(id,code,title,state,chat_id,thread_id,created_by,created_at,
                   updated_at,issue_repo,issue_number)
             VALUES (?1,?1,'t','inbox','P1','M','A',1,1,?2,?3)`,
        )
        .run(id, repo, n),
    );
  expect(() => insert("X1", "alex09x/app", 7)).toThrow();
  // Another number, another repository, and no issue at all are fine.
  insert("X2", "alex09x/app", 8);
  insert("X3", "alex09x/other", 7);
  insert("X4", null, null);
  insert("X5", null, null);
});

test("an untrusted author's Request is pending; a trusted author's needs no approval", () => {
  const b = issues({ issues_auto: true, trusted_authors: ["alex09x", "Carol"] });
  const own = b.from(1, "Alex09x").out().request;
  expect([own.approval, own.auto]).toEqual(["none", true]);
  const carol = b.from(2, "CAROL").out().request;
  expect([carol.approval, carol.auto]).toEqual(["none", true]);
  const mallory = b.from(3, "mallory").out().request;
  expect([mallory.approval, mallory.auto, mallory.state]).toEqual(["pending", false, "inbox"]);
  expect(mallory.issue_author).toBe("mallory");
  // A trusted author with the setting off is not automatic; an ordinary Request never is.
  workSetRepoLink(b.db, "app", { issues_auto: false }, "O", 20);
  const quiet = b.from(4, "alex09x").out().request;
  expect([quiet.approval, quiet.auto]).toEqual(["none", false]);
  const plain = b.request("RP", "plain");
  expect([plain.approval, plain.auto, plain.issue_repo]).toEqual(["none", false, null]);
  // Changing the list later does not re-evaluate a Request made.
  workSetRepoLink(b.db, "app", { trusted_authors: ["mallory"], issues_auto: true }, "O", 21);
  expect(workRequest(b.db, mallory.id)?.approval).toBe("pending");
  expect(workRequest(b.db, own.id)?.approval).toBe("none");
});

test("no Request without a link or with intake off; an issue taken stays found", () => {
  const b = issues();
  const made = b.from(5, "alex09x").out().request;
  expect(thrown(() => b.from(6, "alex09x", { binding: "nope" }).out()).detail.kind).toBe(
    "not_found",
  );
  workSetRepoLink(b.db, "app", { issues_intake: false }, "O", 20);
  const off = b.from(6, "alex09x");
  expect(thrown(() => off.out()).detail.kind).toBe("work_rule");
  expect(message(b.db, off.line)).toBeNull();
  expect(b.from(5, "alex09x").out()).toEqual({ request: made, created: false });
  workSetRepoLink(b.db, "app", { github: null }, "O", 21);
  expect(thrown(() => b.from(6, "alex09x").out()).detail.kind).toBe("work_rule");
  for (const over of [{ number: 0 }, { number: 1.5 }, { author: "" }, { url: "" }]) {
    expect(thrown(() => b.from(9, "alex09x", over).out()).detail.kind).toBe("work_rule");
  }
  expect(requestsOf(b.db)).toHaveLength(1);
});

function pending(b: ReturnType<typeof issues>): Request {
  return b.from(3, "mallory").out().request;
}

test("approve makes a pending Request an ordinary Inbox Request", () => {
  const b = issues();
  const r = pending(b);
  const { now, post } = b.owner();
  const ok = workApproveRequest(b.db, r.id, r.rev, { actor: "O", role: null, now }, post);
  expect([ok.state, ok.approval, ok.rev, ok.auto]).toEqual(["inbox", "approved", 2, false]);
  expect(workLog(b.db, r.id).map((e) => e.op)).toEqual(["created", "approved"]);
  // It moves like any other Request now.
  const shaped = b.moved(ok, "shaping");
  expect(shaped.state).toBe("shaping");
  // Not twice.
  const again = b.owner();
  const e = thrown(() =>
    workApproveRequest(
      b.db,
      r.id,
      shaped.rev,
      { actor: "O", role: null, now: again.now },
      again.post,
    ),
  );
  expect(e.detail.kind).toBe("work_rule");
});

test("reject cancels a pending Request", () => {
  const b = issues();
  const r = pending(b);
  const { now, post } = b.owner();
  const out = workRejectRequest(b.db, r.id, r.rev, { actor: "O", role: null, now }, post);
  expect([out.state, out.approval, out.rev]).toEqual(["cancelled", "rejected", 2]);
  expect(workLog(b.db, r.id).map((e) => [e.op, e.to_state])).toEqual([
    ["created", "inbox"],
    ["rejected", "cancelled"],
  ]);
  const again = b.owner();
  const e = thrown(() =>
    workRejectRequest(b.db, r.id, out.rev, { actor: "O", role: null, now: again.now }, again.post),
  );
  expect(e.detail.kind).toBe("work_rule");
  expect(workRequest(b.db, r.id)?.state).toBe("cancelled");
});

test("approve and reject are refused for a Request that is not pending", () => {
  const b = issues();
  const trusted = b.from(1, "alex09x").out().request;
  const plain = b.request("RP", "plain");
  for (const r of [trusted, plain]) {
    for (const act of [workApproveRequest, workRejectRequest]) {
      const { now, post } = b.owner();
      const e = thrown(() => act(b.db, r.id, r.rev, { actor: "O", role: null, now }, post));
      expect(e.detail.kind).toBe("work_rule");
      expect(message(b.db, post.msg.id)).toBeNull();
      expect(workRequest(b.db, r.id)).toEqual(r);
    }
  }
});

test("a Request that waits cannot be moved, and only a person who administers settles it", () => {
  const b = issues();
  const r = pending(b);
  for (const to of ["shaping", "building", "done", "cancelled"]) {
    const e = thrown(() => b.moved(r, to));
    expect(e.detail.kind).toBe("work_rule");
  }
  expect(workRequest(b.db, r.id)).toEqual(r);
  // A member may not; nor a stale revision; nor a Request that is not there.
  for (const act of [workApproveRequest, workRejectRequest]) {
    const m = b.owner();
    expect(
      thrown(() => act(b.db, r.id, r.rev, { actor: "A", role: null, now: m.now }, m.post)).detail
        .kind,
    ).toBe("forbidden");
    const s = b.owner();
    expect(
      thrown(() => act(b.db, r.id, r.rev + 1, { actor: "O", role: null, now: s.now }, s.post))
        .detail,
    ).toEqual({ kind: "stale", rev: r.rev });
    const n = b.owner();
    expect(
      thrown(() => act(b.db, "nope", 1, { actor: "O", role: null, now: n.now }, n.post)).detail
        .kind,
    ).toBe("not_found");
  }
  expect(workRequest(b.db, r.id)).toEqual(r);
});
