/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue` for a group of Requests against a real server and a real remote:
// the second Request is not built before the first one's Ticket has landed,
// the Tickets land on the group's branch (made from the base) and the base
// stays where it was, a landing that ended after its push is finished after a
// restart, and a Ticket outside any group lands on the base as before.

import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { EXIT_OK } from "../src/index.ts";
import { groupBranch } from "../src/queue-group.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { projectId } from "./messaging-support.ts";
import { agent, git, pass, policy, shop } from "./runner-support.ts";

setDefaultTimeout(120_000);

type Json = Record<string, unknown>;

const BRANCH = "hmu/group/g1";

const info = async (h: Harness, name: string) =>
  JSON.parse(await ok(h, ["-p", "shop", "--json", "ticket", "show", name])) as Json;
const head = async (h: Harness, name: string) =>
  String((((await info(h, name)).runs as Json[])[0] as Json).head_sha);
const g = (h: Harness, origin: string, ...args: string[]) =>
  git(h.dir, ["--git-dir", origin, ...args]);

/** A second Request `more` in Building with its Ticket more#1 Ready. */
async function second(h: Harness): Promise<void> {
  const spec = join(h.dir, "SPEC2.md");
  writeFileSync(spec, "Goal: a second page.\n");
  const base = ["-p", "shop"];
  await ok(h, [...base, "request", "new", "#dev", "More:", "a", "page", "--text", "Another."]);
  await ok(h, [...base, "request", "move", "more", "shaping"]);
  await ok(h, [...base, "request", "spec", "more", "--file", spec]);
  await ok(h, [...base, "request", "move", "more", "building", "--if-rev", "3"]);
  const title = ["Write", "the", "second", "page", "-c", "page2.html opens", "--profile", "web"];
  // Ready at once: its Request is building and nothing blocks it.
  await ok(h, [...base, "ticket", "new", "more", ...title]);
}

/** Make group g1 of Requests `codes` (approved, in this order), as the stand's own decision does. */
function group(h: Harness, codes: string[]): void {
  const db = getProjectDb(h.srv.state.projects, projectId(h, "shop"));
  const c = new Database(db.path);
  try {
    c.run(
      `INSERT INTO request_groups(id, seq, code, state, reason, decision_id, created_at, created_by,
         updated_at) VALUES ('G1', 1, 'g1', 'approved', 'Both change the site.', 'D1', 1, 'A', 1)`,
    );
    for (const [i, code] of codes.entries()) {
      c.run(
        `INSERT INTO request_group_items(request_id, group_id, position, reason, added_at, added_by)
           SELECT id, 'G1', ?2, 'Same site.', 1, 'A' FROM work_requests WHERE code=?1`,
        [code, i + 1],
      );
    }
  } finally {
    c.close();
  }
}

const accept = async (h: Harness, name: string) => {
  const v = await info(h, name);
  await ok(h, ["-p", "shop", "ticket", "accept", name, "--if-rev", String(v.rev)]);
};

/** The Queue device of repository `web`, enrolled for the remote `origin`. */
async function enrollQueue(h: Harness, origin: string): Promise<void> {
  await ok(h, ["-p", "shop", "agent", "new", "lander"]);
  await ok(h, ["agent", "enroll", "shop/lander"]);
  await ok(h, ["-p", "shop", "group", "add", "dev", "lander"]);
  const k = JSON.parse(
    readFileSync(join(h.configDir(), "agents/shop", "lander.json"), "utf8"),
  ) as Json;
  await ok(h, [
    ...["-p", "shop", "queue", "enroll", "lander", "--repo", "web"],
    ...["--device", String(k.device_id)],
  ]);
  const profile = JSON.parse(
    await ok(h, ["-p", "shop", "--json", "profile", "show", "web"]),
  ) as Json;
  const file = join(h.configDir(), "queue/shop/lander.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      agent_id: k.agent_id,
      repo: "web",
      url: origin,
      base: "main",
      profiles: { web: { rev: profile.rev, sha256: profile.sha256 } },
      git_env: ["HOME", "PATH"],
    }),
  );
}

/** One Queue pass; `crash`: it ends after the push, before the result is recorded. */
async function queue(h: Harness, crash = false): Promise<[number, string]> {
  const vars = { ...h.vars, HMU_WORKER_ANY_OS: "1" };
  const status = await h.run(
    ["--as", "shop/lander", "queue", "--once"],
    crash ? { ...vars, HMU_QUEUE_ENDS_AFTER_PUSH: "1" } : vars,
  );
  return [status, h.out.take()];
}

const writer = (dir: string) =>
  agent(
    dir,
    "writer",
    "case \"$1\" in *'Ticket more#1:'*) echo second > second.txt ;; *) echo first > first.txt ;; esac",
  );

test("a group's Requests are built one after another and land on the group's branch, not the base", async () => {
  const h = await Harness.start();
  const origin = await shop(h, writer(h.dir), []);
  policy(h, writer(h.dir));
  await second(h);
  group(h, ["site", "more"]);
  expect((await pass(h))[0]).toBe(EXIT_OK);
  // The group's branch is not made yet: nothing of the group is built.
  expect((await info(h, "site#1")).runs).toHaveLength(0);
  // The Queue makes the branch from the base as it is now, when the group has started.
  await enrollQueue(h, origin);
  const start = g(h, origin, "rev-parse", "main");
  const [made, said] = await queue(h);
  expect(made).toBe(EXIT_OK);
  expect(said).toContain(`g1: branch ${BRANCH} is made from main`);
  expect(g(h, origin, "rev-parse", `refs/heads/${BRANCH}`)).toBe(start);
  const base = start;
  // A second pass of the Queue makes nothing again.
  expect((await queue(h))[1]).not.toContain("is made from");
  expect(g(h, origin, "rev-parse", `refs/heads/${BRANCH}`)).toBe(start);
  expect((await pass(h))[0]).toBe(EXIT_OK);
  expect((await info(h, "site#1")).runs).toHaveLength(1);
  // c1: the second Request gets no Run while the first one's Ticket has not landed.
  expect((await pass(h))[0]).toBe(EXIT_OK);
  expect(((await info(h, "more#1")).runs as Json[]).length).toBe(0);
  await accept(h, "site#1");
  expect((await pass(h))[0]).toBe(EXIT_OK);
  expect(((await info(h, "more#1")).runs as Json[]).length).toBe(0);
  // c2 and c4: the landing ends after the push; the branch holds the candidate, the base stays
  // where it was, and the Ticket is still in its landing.
  const first = await head(h, "site#1");
  const [status] = await queue(h, true);
  expect(status).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain("ended after the base update");
  expect((await info(h, "site#1")).queue).toBe("landing");
  expect(g(h, origin, "rev-parse", `refs/heads/${BRANCH}`)).toBe(first);
  expect(g(h, origin, "rev-parse", "main")).toBe(base);
  // The restart reads the branch back and finishes the same landing.
  expect((await queue(h))[0]).toBe(EXIT_OK);
  expect((await info(h, "site#1")).state).toBe("done");
  expect(g(h, origin, "rev-parse", "main")).toBe(base);
  expect(g(h, origin, "show", `${BRANCH}:first.txt`)).toBe("first");
  // The first Request is done: its turn is over and the second one is built.
  expect((await pass(h))[0]).toBe(EXIT_OK);
  expect(((await info(h, "more#1")).runs as Json[]).length).toBe(1);
  await accept(h, "more#1");
  // The branch is deleted on the remote after the first Ticket landed: the landing stops, it does
  // not make the branch again from the base (that would drop the first Ticket), and nothing moves.
  const landed = g(h, origin, "rev-parse", `refs/heads/${BRANCH}`);
  g(h, origin, "update-ref", "-d", `refs/heads/${BRANCH}`);
  expect((await queue(h))[0]).not.toBe(EXIT_OK);
  expect(h.err.take()).toContain(`The group branch ${BRANCH} is gone from the remote`);
  expect(g(h, origin, "for-each-ref", "--format=%(refname)", "refs/heads/hmu/group")).toBe("");
  expect(g(h, origin, "rev-parse", "main")).toBe(base);
  expect((await info(h, "more#1")).state).not.toBe("done");
  // A person restores the branch to the last landed commit; the same landing then goes through.
  g(h, origin, "update-ref", `refs/heads/${BRANCH}`, landed);
  expect((await queue(h))[0]).toBe(EXIT_OK);
  expect((await info(h, "more#1")).state).toBe("done");
  expect(g(h, origin, "rev-parse", "main")).toBe(base);
  expect(g(h, origin, "show", `${BRANCH}:second.txt`)).toBe("second");
  expect(g(h, origin, "show", `${BRANCH}:first.txt`)).toBe("first");
  expect(g(h, origin, "rev-list", "--count", `${first}..${BRANCH}`)).not.toBe("0");
});

test("a Ticket outside any group lands on the base and makes no group branch", async () => {
  const h = await Harness.start();
  const origin = await shop(h, writer(h.dir), []);
  policy(h, writer(h.dir));
  expect((await pass(h))[0]).toBe(EXIT_OK);
  const built = await head(h, "site#1");
  await accept(h, "site#1");
  await enrollQueue(h, origin);
  expect((await queue(h))[0]).toBe(EXIT_OK);
  expect((await info(h, "site#1")).state).toBe("done");
  expect(g(h, origin, "rev-parse", "main")).toBe(built);
  expect(g(h, origin, "for-each-ref", "--format=%(refname)", "refs/heads/hmu/group")).toBe("");
});

test("the group branch of a hand-off has one form, or the Queue refuses it", () => {
  expect(groupBranch({})).toBeUndefined();
  expect(groupBranch({ group_branch: null })).toBeUndefined();
  expect(groupBranch({ group_branch: "hmu/group/g12" })).toBe("hmu/group/g12");
  for (const bad of ["main", "hmu/group/g0", "hmu/group/g1/x", "hmu/group/../main", 3, ""]) {
    expect(() => groupBranch({ group_branch: bad })).toThrow(
      "The Queue hand-off names a group branch of an unknown form.",
    );
  }
});
