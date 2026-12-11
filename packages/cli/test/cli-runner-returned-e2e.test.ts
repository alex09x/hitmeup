/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Ticket that group review sent back from Done starts from the group branch, where its
// earlier result already lies, even when the ref of that result is gone from the remote.
// The Run sees the landed change, the review note and the review feedback.

import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { sendBackTx } from "@hitmeup/store/src/project/request-groups-fix.ts";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { projectId } from "./messaging-support.ts";
import { agent, git, pass, policy, results, shop } from "./runner-support.ts";

setDefaultTimeout(120_000);

type Json = Record<string, unknown>;

const BRANCH = "hmu/group/g1";
const FEEDBACK = "The page has no heading";
const PROBLEM = "The page must name its owner";

const info = async (h: Harness) =>
  JSON.parse(await ok(h, ["-p", "shop", "--json", "ticket", "show", "site#1"])) as Json;
const g = (h: Harness, origin: string, ...args: string[]) =>
  git(h.dir, ["--git-dir", origin, ...args]);

/** Run `body` with the project's database open. */
function withDb(h: Harness, body: (c: Database) => void): void {
  const c = new Database(getProjectDb(h.srv.state.projects, projectId(h, "shop")).path);
  try {
    body(c);
  } finally {
    c.close();
  }
}

/** Group g1 of the Request `site`, approved. */
function group(h: Harness): void {
  withDb(h, (c) => {
    c.run(
      `INSERT INTO request_groups(id, seq, code, state, reason, decision_id, created_at, created_by,
         updated_at) VALUES ('G1', 1, 'g1', 'approved', 'One page.', 'D1', 1, 'A', 1)`,
    );
    c.run(
      `INSERT INTO request_group_items(request_id, group_id, position, reason, added_at, added_by)
         SELECT id, 'G1', 1, 'Same site.', 1, 'A' FROM work_requests WHERE code='site'`,
    );
  });
}

/** The Queue device of repository `web`, enrolled for the remote `origin`. */
async function enrollQueue(h: Harness, origin: string): Promise<void> {
  await ok(h, ["-p", "shop", "agent", "new", "lander"]);
  await ok(h, ["agent", "enroll", "shop/lander"]);
  await ok(h, ["-p", "shop", "group", "add", "dev", "lander"]);
  const k = JSON.parse(
    readFileSync(join(h.configDir(), "agents/shop", "lander.json"), "utf8"),
  ) as Json;
  const device = ["--device", String(k.device_id)];
  await ok(h, ["-p", "shop", "queue", "enroll", "lander", "--repo", "web", ...device]);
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

/** One Queue pass: its exit status; its output is taken so the next command reads its own. */
async function queue(h: Harness): Promise<number> {
  const status = await h.run(["--as", "shop/lander", "queue", "--once"], {
    ...h.vars,
    HMU_WORKER_ANY_OS: "1",
  });
  h.out.take();
  return status;
}

/** The first Run adds first.txt; a later one records what it was given and what it saw. */
const writer = (dir: string) =>
  agent(
    dir,
    "writer",
    `if [ -f first.txt ]; then
  printf '%s' "$1" > "${dir}/second-prompt.txt"
  git rev-parse HEAD > "${dir}/second-head.txt"
  cp first.txt "${dir}/second-seen.txt"
  echo fix > fix.txt
else
  echo first > first.txt
fi`,
  );

test("a Ticket sent back from Done starts from the group branch though its result ref is gone", async () => {
  const h = await Harness.start();
  const origin = await shop(h, writer(h.dir), []);
  policy(h, writer(h.dir));
  group(h);
  await enrollQueue(h, origin);
  // The Queue makes the group branch; the Ticket is built, accepted and lands on it.
  expect(await queue(h)).toBe(EXIT_OK);
  expect((await pass(h))[0]).toBe(EXIT_OK);
  const built = await info(h);
  const run = (built.runs as Json[])[0] as Json;
  await ok(h, ["-p", "shop", "ticket", "accept", "site#1", "--if-rev", String(built.rev)]);
  expect(await queue(h)).toBe(EXIT_OK);
  expect((await info(h)).state).toBe("done");
  expect(g(h, origin, "show", `${BRANCH}:first.txt`)).toBe("first");
  const tip = g(h, origin, "rev-parse", `refs/heads/${BRANCH}`);
  // The result ref of the Ticket is deleted from the remote.
  const refs = results(origin)
    .map(([ref]) => ref)
    .filter((ref) => ref !== `refs/heads/${BRANCH}`);
  expect(refs.length).toBeGreaterThan(0);
  for (const ref of refs) g(h, origin, "update-ref", "-d", ref);
  expect(results(origin).map(([ref]) => ref)).toEqual([`refs/heads/${BRANCH}`]);
  // Review findings on the first Run's result, then group review sends the Ticket back to Ready.
  withDb(h, (c) => {
    c.run(`CREATE TEMP TABLE review_run AS SELECT * FROM work_runs WHERE id=?1`, [String(run.id)]);
    c.run(
      `UPDATE review_run SET id='review-run', purpose='review', fence=fence+100,
         claim_key='review-run', state='done', head_sha=NULL, ref=NULL, candidate_id=?1,
         verdict=?2`,
      [
        String(run.id),
        JSON.stringify({ criteria: [{ id: "c1", outcome: "unmet", reason: FEEDBACK }] }),
      ],
    );
    c.run("INSERT INTO work_runs SELECT * FROM review_run");
    sendBackTx(
      c,
      { id: "G1", code: "g1" },
      "review",
      tip,
      [{ file: "first.txt", why: PROBLEM }],
      [{ ticket: "site#1", files: ["first.txt"] }],
      "A",
      Date.now(),
    );
  });
  const back = await info(h);
  expect(back.state).toBe("ready");
  const [code, out] = await pass(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain("started");
  expect(h.err.take()).not.toContain("could not be fetched");
  expect(out).not.toContain("could not be fetched");
  const after = await info(h);
  expect(after.state).toBe("review");
  expect((after.runs as Json[]).some((r) => r.state === "failed")).toBe(false);
  // The workspace was made from the group branch commit and holds the landed change.
  expect(readFileSync(join(h.dir, "second-head.txt"), "utf8").trim()).toBe(tip);
  expect(readFileSync(join(h.dir, "second-seen.txt"), "utf8").trim()).toBe("first");
  // The prompt carries the group review note and the review feedback.
  expect(existsSync(join(h.dir, "second-prompt.txt"))).toBe(true);
  const prompt = readFileSync(join(h.dir, "second-prompt.txt"), "utf8");
  expect(prompt).toContain(`The group review of group g1 found: first.txt: ${PROBLEM}`);
  expect(prompt).toContain(FEEDBACK);
});
