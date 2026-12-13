/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A stand for the end-to-end tests of the group merge Run landed by the Queue:
// the real server, a local git origin (also the project's store), the Queue of
// the repository, a merge worker lane with a scripted agent, and group g1 whose
// branch and the base change shared.txt differently.

import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Client } from "@hitmeup/client";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { EXIT_OK } from "../src/index.ts";
import { login, machine } from "../src/worker-auth.ts";
import { serveGroupMerges } from "../src/worker-group-merge.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { projectId } from "./messaging-support.ts";
import { agent, git, pass, policy, shop } from "./runner-support.ts";
import { ANY_OS } from "./worker-team-support.ts";

type Json = Record<string, unknown>;

export const BRANCH = "hmu/group/g1";
export const REF = `refs/heads/${BRANCH}`;
const OWNER = { name: "Test Owner", email: "owner@example.org" };
const never = new Promise<string>(() => {});

/** The agent that resolves shared.txt keeping both sides. */
export const BOTH = "printf 'branch\\nmain\\n' > shared.txt";
/** An agent that does not finish its work. */
export const BROKEN = "exit 7";

export interface Stand {
  h: Harness;
  origin: string;
  client: Client;
  /** git on the origin. */
  g: (...args: string[]) => string;
  /** A commit of `file` = `text` on `from`, pushed to branch `ref` of the origin. */
  commit: (ref: string, file: string, text: string, from: string) => void;
  /** One pass of the Queue: its output. */
  queue: () => Promise<string>;
  /** One pass of the merge lane with an agent that runs `body`; how many results it reported. */
  lane: (body: string) => Promise<number>;
  /** The group's row. */
  group: () => Json;
  /** Ticket site#1's row. */
  ticket: () => Json;
  /** How many Requests there are. */
  requests: () => number;
}

function rows<T>(h: Harness, sql: string): T[] {
  const db = getProjectDb(h.srv.state.projects, projectId(h, "shop"));
  const c = new Database(db.path);
  try {
    return c.query<T, []>(sql).all();
  } finally {
    c.close();
  }
}

/** Group g1 of Request `site`, approved, as the stand's own decision makes it. */
function makeGroup(h: Harness): void {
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

/**
 * The stand: the group's branch is made from the base as it is; with `ticket` the group's Ticket
 * is built and accepted too. The base and the branch have not diverged yet (`conflict` does it).
 */
export async function stand(ticket: boolean): Promise<Stand> {
  const h = await Harness.start();
  h.vars = { ...h.vars, ...ANY_OS };
  // The sync between landings commits with the machine's own git identity; a build node may have
  // none, so the stand gives this process one (the config is read from the Queue's own process).
  const gitconfig = join(h.dir, "gitconfig");
  writeFileSync(gitconfig, `[user]\n\tname = ${OWNER.name}\n\temail = ${OWNER.email}\n`);
  const writer = agent(h.dir, "writer", "echo first > first.txt");
  const origin = await shop(h, writer, []);
  policy(h, writer);
  const g = (...args: string[]) => git(h.dir, ["--git-dir", origin, ...args]);
  const commit = (ref: string, file: string, text: string, from: string) => {
    const w = join(h.dir, `clone-${Math.random().toString(36).slice(2)}`);
    git(h.dir, ["clone", "-q", origin, w]);
    git(w, ["checkout", "-q", "--detach", from]);
    writeFileSync(join(w, file), text);
    git(w, ["add", "."]);
    const who = ["-c", "user.name=Fixture", "-c", "user.email=f@example.invalid"];
    git(w, [...who, "commit", "-q", "-m", file]);
    git(w, ["push", "-q", "-f", origin, `HEAD:refs/heads/${ref}`]);
  };
  commit("main", "shared.txt", "0", g("rev-parse", "main"));
  makeGroup(h);
  await enrollQueue(h, origin);
  const queue = async () => {
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = gitconfig;
    let status: number;
    try {
      status = await h.run(["--as", "shop/lander", "queue", "--once"], h.vars);
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previous;
    }
    const text = h.out.take() + h.err.take();
    expect([status, text]).toEqual([EXIT_OK, expect.any(String)]);
    return text;
  };
  await queue();
  expect(g("rev-parse", REF)).toBe(g("rev-parse", "main"));
  if (ticket) {
    expect((await pass(h))[0]).toBe(EXIT_OK);
    const v = JSON.parse(await ok(h, ["-p", "shop", "--json", "ticket", "show", "site#1"])) as Json;
    await ok(h, ["-p", "shop", "ticket", "accept", "site#1", "--if-rev", String(v.rev)]);
  }
  await ok(h, ["worker", "enroll", "--name", "box"]);
  const [client] = await login(machine(h.env(h.vars)));
  const lane = (body: string) => {
    const program = agent(h.dir, `merger-${Math.random().toString(36).slice(2)}`, body);
    return serveGroupMerges(client, {
      configDir: h.configDir(),
      choose: async () => ({ argv: [program], acp: false }),
      identity: async () => OWNER,
      cancel: never,
      stopped: () => false,
    });
  };
  const one = <T>(sql: string) => (rows<T>(h, sql)[0] ?? {}) as T;
  return {
    h,
    origin,
    client,
    g,
    commit,
    queue,
    lane,
    group: () => one<Json>("SELECT * FROM request_groups WHERE code='g1'"),
    ticket: () => one<Json>("SELECT * FROM work_tickets"),
    requests: () => rows<{ n: number }>(h, "SELECT count(*) AS n FROM work_requests")[0]?.n ?? -1,
  };
}

/** The base and the group branch change shared.txt differently, from where the branch was made. */
export function conflict(s: Stand): { branch: string; main: string } {
  const start = s.g("rev-parse", "main");
  s.commit(BRANCH, "shared.txt", "branch", start);
  s.commit("main", "shared.txt", "main", start);
  const main = s.g("rev-parse", "main");
  // A zero-behind report releases parked Tickets only on the recorded current base.
  const db = getProjectDb(s.h.srv.state.projects, projectId(s.h, "shop"));
  const c = new Database(db.path);
  try {
    c.run(
      "INSERT INTO ci_base(repo,branch,state,head_sha,changed_at,updated_at) VALUES ('web','main','green',?1,1,1)",
      [main],
    );
  } finally {
    c.close();
  }
  return { branch: s.g("rev-parse", REF), main };
}

/** The merge result the server holds for g1: the commits and the ref of the Run. */
export function result(s: Stand): { old_head: string; base_sha: string; head_sha: string } {
  return JSON.parse(String(s.group().merge_result)) as {
    old_head: string;
    base_sha: string;
    head_sha: string;
  };
}
