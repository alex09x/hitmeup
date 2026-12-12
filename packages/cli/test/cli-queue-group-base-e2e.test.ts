/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue` lands a group's Ticket on a branch that follows the base (no Rust
// counterpart): the base moved on after the branch was made, the landing merges
// it into the branch first, and the candidate's own change holds only the
// Ticket's files. A base and a branch that change the same lines stop the
// landing with a manual red, and nothing is pushed.

import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { workerReadyHint } from "@hitmeup/store/src/project/worker-team.ts";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { projectId } from "./messaging-support.ts";
import { agent, git, pass, policy, shop } from "./runner-support.ts";

setDefaultTimeout(120_000);

type Json = Record<string, unknown>;

const BRANCH = "hmu/group/g1";

const info = async (h: Harness, name: string) =>
  JSON.parse(await ok(h, ["-p", "shop", "--json", "ticket", "show", name])) as Json;
const g = (h: Harness, origin: string, ...args: string[]) =>
  git(h.dir, ["--git-dir", origin, ...args]);

/** Group g1 of Request `site`, approved, as the stand's own decision makes it. */
function group(h: Harness): void {
  const db = getProjectDb(h.srv.state.projects, projectId(h, "shop"));
  const c = new Database(db.path);
  try {
    c.run(
      `INSERT INTO request_groups(id, seq, code, state, reason, decision_id, created_at, created_by,
         updated_at) VALUES ('G1', 1, 'g1', 'approved', 'Same site.', 'D1', 1, 'A', 1)`,
    );
    c.run(
      `INSERT INTO request_group_items(request_id, group_id, position, reason, added_at, added_by)
         SELECT id, 'G1', 1, 'Same site.', 1, 'A' FROM work_requests WHERE code='site'`,
    );
  } finally {
    c.close();
  }
}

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

async function queue(h: Harness): Promise<number> {
  // Bringing the group branch up to date commits with the machine's own git identity; a build
  // node may have none, so this process gets one (the Queue reads it from its own process).
  const gitconfig = join(h.dir, "gitconfig");
  writeFileSync(gitconfig, "[user]\n\tname = Queue Owner\n\temail = owner@example.invalid\n");
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = gitconfig;
  let status: number;
  try {
    status = await h.run(["--as", "shop/lander", "queue", "--once"], {
      ...h.vars,
      HMU_WORKER_ANY_OS: "1",
    });
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
  }
  h.out.take();
  h.err.take();
  return status;
}

/** A commit of `file` = `text` on top of `from`, pushed to `ref` of the origin, from a clone. */
function commit(h: Harness, origin: string, ref: string, file: string, text: string, from: string) {
  const w = join(h.dir, `clone-${Math.random().toString(36).slice(2)}`);
  git(h.dir, ["clone", "-q", origin, w]);
  git(w, ["checkout", "-q", "--detach", from]);
  writeFileSync(join(w, file), text);
  git(w, ["add", "."]);
  git(w, [
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=f@example.invalid",
    "commit",
    "-q",
    "-m",
    `${file}`,
  ]);
  git(w, ["push", "-q", "-f", origin, `HEAD:refs/heads/${ref}`]);
}

/** The group started, its branch made, the Ticket built on that base and accepted. */
async function ready(h: Harness) {
  const writer = agent(h.dir, "writer", "echo first > first.txt");
  const origin = await shop(h, writer, []);
  policy(h, writer);
  group(h);
  await enrollQueue(h, origin);
  const start = g(h, origin, "rev-parse", "main");
  expect(await queue(h)).toBe(EXIT_OK);
  expect(g(h, origin, "rev-parse", `refs/heads/${BRANCH}`)).toBe(start);
  expect((await pass(h))[0]).toBe(EXIT_OK);
  const v = await info(h, "site#1");
  await ok(h, ["-p", "shop", "ticket", "accept", "site#1", "--if-rev", String(v.rev)]);
  return { origin, start };
}

test("a zero behind report still wakes the Queue after the base moves", async () => {
  const h = await Harness.start();
  const writer = agent(h.dir, "writer", "echo first > first.txt");
  const origin = await shop(h, writer, []);
  policy(h, writer);
  group(h);
  await enrollQueue(h, origin);
  expect(await queue(h)).toBe(EXIT_OK);
  expect(await queue(h)).toBe(EXIT_OK);
  const db = getProjectDb(h.srv.state.projects, projectId(h, "shop"));
  const c = new Database(db.path);
  const row = c
    .query<{ behind: number; chat_id: string }, []>(
      "SELECT g.behind, r.chat_id FROM request_groups g JOIN request_group_items i ON i.group_id=g.id JOIN work_requests r ON r.id=i.request_id WHERE g.code='g1'",
    )
    .get();
  c.close();
  expect(row?.behind).toBe(0);
  const start = g(h, origin, "rev-parse", "main");
  commit(h, origin, "main", "newer.txt", "from the base", start);
  const k = JSON.parse(
    readFileSync(join(h.configDir(), "agents/shop", "lander.json"), "utf8"),
  ) as Json;
  expect(
    workerReadyHint(
      db,
      row!.chat_id,
      "web",
      {
        role: "queue",
        agent_id: String(k.agent_id),
        device_id: String(k.device_id),
        label: "queue",
        family: "codex",
      },
      Date.now(),
    ),
  ).not.toBeNull();
  expect(await queue(h)).toBe(EXIT_OK);
  expect(g(h, origin, "show", `${BRANCH}:newer.txt`)).toBe("from the base");
});

test("the base moved on: the landing merges it into the group branch, the candidate holds only the Ticket's files", async () => {
  const h = await Harness.start();
  const { origin, start } = await ready(h);
  commit(h, origin, "main", "newer.txt", "from the base", start);
  const main = g(h, origin, "rev-parse", "main");
  expect(await queue(h)).toBe(EXIT_OK);
  expect((await info(h, "site#1")).state).toBe("done");
  const tip = `refs/heads/${BRANCH}`;
  // c1: the branch holds the base's newer commit and the landed candidate.
  expect(g(h, origin, "merge-base", "--is-ancestor", main, tip)).toBe("");
  expect(g(h, origin, "show", `${tip}:newer.txt`)).toBe("from the base");
  expect(g(h, origin, "show", `${tip}:first.txt`)).toBe("first");
  // c2: against the branch as the landing found it (merged with the base), only first.txt changed.
  const before = g(h, origin, "rev-parse", `${tip}^1`);
  expect(g(h, origin, "show", `${before}:newer.txt`)).toBe("from the base");
  expect(g(h, origin, "diff", "--name-only", before, tip)).toBe("first.txt");
  // c6: the base itself stayed where it was.
  expect(g(h, origin, "rev-parse", "main")).toBe(main);
});

test("the base and the branch change the same lines: nothing is pushed and the Ticket waits with the paths", async () => {
  const h = await Harness.start();
  const writer = agent(h.dir, "writer", "echo first > first.txt");
  const origin = await shop(h, writer, []);
  policy(h, writer);
  const root = g(h, origin, "rev-parse", "main");
  commit(h, origin, "main", "shared.txt", "0", root);
  group(h);
  await enrollQueue(h, origin);
  expect(await queue(h)).toBe(EXIT_OK);
  const start = g(h, origin, "rev-parse", "main");
  expect((await pass(h))[0]).toBe(EXIT_OK);
  const v = await info(h, "site#1");
  await ok(h, ["-p", "shop", "ticket", "accept", "site#1", "--if-rev", String(v.rev)]);
  commit(h, origin, BRANCH, "shared.txt", "branch", start);
  commit(h, origin, "main", "shared.txt", "main", start);
  const [branch, main] = [
    g(h, origin, "rev-parse", `refs/heads/${BRANCH}`),
    g(h, origin, "rev-parse", "main"),
  ];
  await queue(h);
  expect(g(h, origin, "rev-parse", `refs/heads/${BRANCH}`)).toBe(branch);
  expect(g(h, origin, "rev-parse", "main")).toBe(main);
  const after = await info(h, "site#1");
  expect(after.state).not.toBe("done");
  const text = JSON.stringify(after);
  expect(text).toContain(BRANCH);
  expect(text).toContain("shared.txt");
});
