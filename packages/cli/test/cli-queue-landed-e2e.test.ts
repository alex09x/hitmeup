/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu queue` against a real server and a real remote: a candidate the base
// already holds is Done with no new commit, and one that conflicts with a base
// that moved on goes back to Ready for a fix with the reason.

import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { agent, git, pass, policy, shop } from "./runner-support.ts";

setDefaultTimeout(120_000);

type Json = Record<string, unknown>;

const info = async (h: Harness, name: string) =>
  JSON.parse(await ok(h, ["-p", "shop", "--json", "ticket", "show", name])) as Json;

/** Whether git has `merge-tree --write-tree` (2.38 and later), which the Queue's merge uses. */
const writeTree = (() => {
  const m = /(\d+)\.(\d+)/.exec(Bun.spawnSync(["git", "--version"]).stdout.toString());
  return m !== null && (Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 38));
})();

/** Ticket site#1 built and accepted, and the Queue device enrolled: the head of its candidate. */
async function acceptedAndQueued(h: Harness, origin: string): Promise<string> {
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
    }),
  );
  const runs = (await info(h, "site#1")).runs as Json[];
  return String((runs[0] as Json).head_sha);
}

const queue = async (h: Harness) => {
  const vars = { ...h.vars, HMU_WORKER_ANY_OS: "1" };
  const status = await h.run(["--as", "shop/lander", "queue", "--once"], vars);
  return [status, h.out.take()] as const;
};

test("a candidate the base already holds is Done and the base gets no new commit", async () => {
  const h = await Harness.start();
  const origin = await shop(h, agent(h.dir, "writer", "echo first > first.txt"), []);
  policy(h, join(h.dir, "writer"));
  const head = await acceptedAndQueued(h, origin);
  // A lead merged it by hand before the Queue came.
  git(h.dir, ["--git-dir", origin, "update-ref", "refs/heads/main", head]);
  const [status, said] = await queue(h);
  expect(status).toBe(EXIT_OK);
  expect(said).toContain("site#1: done");
  const done = await info(h, "site#1");
  expect(done.state).toBe("done");
  expect(git(h.dir, ["--git-dir", origin, "rev-parse", "main"])).toBe(head);
});

test.skipIf(!writeTree)(
  "a candidate that conflicts with a base that moved on goes back to Ready for a fix",
  async () => {
    const h = await Harness.start();
    const origin = await shop(h, agent(h.dir, "writer", "echo first > first.txt"), []);
    policy(h, join(h.dir, "writer"));
    const head = await acceptedAndQueued(h, origin);
    // The lead's own change to the same file lands first.
    const lead = join(h.dir, "lead");
    git(h.dir, ["clone", "--quiet", "--", origin, lead]);
    writeFileSync(join(lead, "first.txt"), "lead\n");
    git(lead, ["add", "--all"]);
    git(lead, ["commit", "--quiet", "-m", "Lead"]);
    git(lead, ["push", "--quiet", "origin", "HEAD:main"]);
    const moved = git(lead, ["rev-parse", "HEAD"]);
    const [status, said] = await queue(h);
    expect(status).toBe(EXIT_OK);
    expect(said).toContain("site#1: ready");
    const back = await info(h, "site#1");
    expect([back.state, back.fix_round]).toEqual(["ready", 1]);
    expect(String(back.note)).toContain("The base moved and the candidate conflicts with it.");
    expect(git(h.dir, ["--git-dir", origin, "rev-parse", "main"])).toBe(moved);
    expect(moved).not.toBe(head);
  },
);
