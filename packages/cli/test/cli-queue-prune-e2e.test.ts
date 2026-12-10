/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue prune` (no Rust counterpart): the one-off cleanup of the Run
// branches of Requests that were closed before the Queue deleted them itself.
// The Run branch is checked out in the working folder while the Ticket lands, so
// git refuses to delete it and the Queue's own cleaning leaves it behind (in the
// folder and on the remote); then the command removes it.

import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { EXIT_OK } from "../src/index.ts";
import { type FakeGithub, fakeGh, startFakeGithub } from "./fake-github.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { projectId } from "./messaging-support.ts";
import { agent, git, pass, results, shop } from "./runner-support.ts";

setDefaultTimeout(120_000);

type Json = Record<string, unknown>;

const info = async (h: Harness, name: string) =>
  JSON.parse(await ok(h, ["-p", "shop", "--json", "ticket", "show", name])) as Json;

/** The Queue of project shop on repository web, whose working folder is a clone of the stand-in for GitHub. */
async function stand(h: Harness, github?: string): Promise<{ origin: string; folder: string }> {
  const origin = await shop(h, agent(h.dir, "writer", "echo first > first.txt"), []);
  const folder = join(h.dir, "workspace", "web");
  mkdirSync(join(h.dir, "workspace"), { recursive: true });
  git(h.dir, ["clone", "--quiet", "--", origin, folder]);
  const runner = join(h.configDir(), "runner", "shop", "builder.json");
  const rcfg = JSON.parse(readFileSync(runner, "utf8")) as Json;
  ((rcfg.repos as Record<string, Json>).web as Json).folder = folder;
  writeFileSync(runner, JSON.stringify(rcfg));
  expect((await pass(h))[0]).toBe(EXIT_OK);
  const v = await info(h, "site#1");
  await ok(h, ["-p", "shop", "ticket", "accept", "site#1", "--if-rev", String(v.rev)]);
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
      folder,
      ...(github === undefined ? {} : { github }),
    }),
  );
  return { origin, folder };
}

const queue = async (h: Harness, ...args: string[]) => queueWith(h, {}, ...args);

const queueWith = async (h: Harness, env: Record<string, string>, ...args: string[]) => {
  const status = await h.run(["--as", "shop/lander", "queue", ...args], {
    ...h.vars,
    HMU_WORKER_ANY_OS: "1",
    ...env,
  });
  return [status, h.out.take()] as const;
};

test("queue prune removes the Run branch of a closed Request, and a second run removes nothing", async () => {
  const h = await Harness.start();
  const { origin, folder } = await stand(h);
  const ref = String(((await info(h, "site#1")).runs as Json[])[0]?.ref);
  const branch = ref.replace("refs/heads/", "");
  expect(git(folder, ["for-each-ref", ref])).toContain(ref);
  // The branch is on the remote too, and checked out in the folder: the Queue's own cleaning cannot delete it.
  git(folder, ["push", "--quiet", "origin", `${ref}:${ref}`]);
  git(folder, ["checkout", "--quiet", branch]);
  const [landed, said] = await queue(h, "--once");
  expect(landed).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  expect((await info(h, "site#1")).state).toBe("done");
  expect(results(origin).length).toBe(1);
  expect(git(folder, ["for-each-ref", ref])).toContain(ref);
  git(folder, ["checkout", "--quiet", "main"]);

  // c1 and c3: the branch is gone from the remote and the folder; the output says how many went and stayed.
  const [first, out1] = await queue(h, "prune");
  expect(first).toBe(EXIT_OK);
  expect(out1).toContain("Run branches: removed 1, kept 0");
  expect(results(origin)).toEqual([]);
  expect(git(folder, ["for-each-ref", "refs/heads/hmu"])).toBe("");
  expect(git(folder, ["rev-parse", "--verify", "refs/heads/main"])).not.toBe("");

  // c2: nothing is left to remove; the command still succeeds.
  const [second, out2] = await queue(h, "prune");
  expect(second).toBe(EXIT_OK);
  expect(out2).toContain("Run branches: removed 0, kept 0");
});

/** Copy the Run `from` of site#1 as one more Run of the Ticket on branch `branch`. */
function extraRun(h: Harness, from: string, id: string, fence: number, branch: string): void {
  const c = new Database(getProjectDb(h.srv.state.projects, projectId(h, "shop")).path);
  try {
    c.run("CREATE TEMP TABLE x AS SELECT * FROM work_runs WHERE id=?1", [from]);
    c.run("UPDATE x SET id=?1, fence=?2, claim_key=claim_key||?1, ref=?3", [
      id,
      fence,
      `refs/heads/${branch}`,
    ]);
    c.run("INSERT INTO work_runs SELECT * FROM x");
    c.run("DROP TABLE x");
  } finally {
    c.close();
  }
}

test("queue prune keeps the branch of an open PR and a branch a landing Ticket holds", async () => {
  const h = await Harness.start();
  const fake: FakeGithub = startFakeGithub("acme/widgets");
  try {
    const { origin, folder } = await stand(h, "https://github.com/acme/widgets");
    const env = { HMU_GITHUB_API: fake.apiBase, HMU_GH: fakeGh(h.dir, "machine-token") };
    const run = ((await info(h, "site#1")).runs as Json[])[0] as Json;
    const ref = String(run.ref);
    const gone = ref.replace("refs/heads/", "");
    const open = "hmu/site-1/open-pr";
    const hold = "hmu/site-1/held";
    // As in the test above: the Run branch is checked out while the Ticket lands, so it stays.
    git(folder, ["push", "--quiet", "origin", `${ref}:${ref}`]);
    git(folder, ["checkout", "--quiet", gone]);
    expect((await queueWith(h, env, "--once"))[0]).toBe(EXIT_OK);
    expect((await info(h, "site#1")).state).toBe("done");
    git(folder, ["checkout", "--quiet", "main"]);
    // Two more Runs of the Ticket, on branches pushed like the first.
    extraRun(h, String(run.id), "run-open-pr", 98, open);
    extraRun(h, String(run.id), "run-held", 99, hold);
    const head = git(folder, ["rev-parse", "main"]);
    for (const b of [open, hold])
      git(folder, ["push", "--quiet", "origin", `${head}:refs/heads/${b}`]);
    git(folder, ["fetch", "--quiet", "origin", "refs/heads/hmu/*:refs/heads/hmu/*"]);
    // One branch is the head of an open PR; a Ticket waiting to land has the other as its candidate.
    fake.pulls.push({ number: 1, head: open, base: "main", title: "t", closed: false });
    const c = new Database(getProjectDb(h.srv.state.projects, projectId(h, "shop")).path);
    try {
      c.run("UPDATE work_tickets SET state='accepted', accepted_candidate_id='run-held'");
    } finally {
      c.close();
    }
    const [status, out] = await queueWith(h, env, "prune");
    expect(status).toBe(EXIT_OK);
    expect(out).toContain("removed 1, kept 2");
    expect(out).toContain("1 with an open PR");
    expect(out).toContain("1 held by a landing Ticket");
    const onRemote = (b: string) => git(origin, ["for-each-ref", `refs/heads/${b}`]) !== "";
    const inFolder = (b: string) => git(folder, ["for-each-ref", `refs/heads/${b}`]) !== "";
    expect([onRemote(gone), inFolder(gone)]).toEqual([false, false]);
    for (const b of [open, hold]) expect([onRemote(b), inFolder(b)]).toEqual([true, true]);
  } finally {
    fake.stop();
  }
});
