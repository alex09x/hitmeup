/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The whole way of a Ticket that group review sent back from Done, against a
// real server and git remote: it is reviewed and accepted, the Queue lands it
// on the group branch, its result ref is deleted, group review sends it back,
// the builder returns it unchanged, and the actual review Runner reviews the
// landed change with a deterministic reviewer that checks the exact group
// review remark. Its verdict moves the Ticket through the server API. Once the
// candidate commit itself lands, once landing rebuilds it on another Ticket's
// commit (a new commit identity).

import { Database } from "bun:sqlite";
import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { sendBackTx } from "@hitmeup/store/src/project/request-groups-fix.ts";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { projectId } from "./messaging-support.ts";
import { agent, git, pass, passAs, policyFor, results, shop } from "./runner-support.ts";

setDefaultTimeout(180_000);

type Json = Record<string, unknown>;

const BRANCH = "hmu/group/g1";
const PROBLEM = "The page must name its owner";
const REMARK = `The group review of group g1 found: first.txt: ${PROBLEM}`;
const MET =
  '{"criteria":[{"id":"c1","outcome":"met","reason":"The page opens; the remark does not apply."}]}';

const info = async (h: Harness) =>
  JSON.parse(await ok(h, ["-p", "shop", "--json", "ticket", "show", "site#1"])) as Json;
const g = (h: Harness, origin: string, ...args: string[]) =>
  git(h.dir, ["--git-dir", origin, ...args]);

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

const keyOf = (h: Harness, name: string) =>
  JSON.parse(readFileSync(join(h.configDir(), "agents/shop", `${name}.json`), "utf8")) as Json;

/** Allow `name`'s Runner device with model family `family`. */
const allow = (h: Harness, name: string, family: string) =>
  ok(h, [
    "-p",
    "shop",
    "runner",
    "allow",
    name,
    "--device",
    String(keyOf(h, name).device_id),
    "--family",
    family,
  ]);

/** The Queue device of repository `web`, enrolled for the remote `origin`. */
async function enrollQueue(h: Harness, origin: string): Promise<void> {
  await ok(h, ["-p", "shop", "agent", "new", "lander"]);
  await ok(h, ["agent", "enroll", "shop/lander"]);
  await ok(h, ["-p", "shop", "group", "add", "dev", "lander"]);
  const k = keyOf(h, "lander");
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

async function queue(h: Harness): Promise<number> {
  const status = await h.run(["--as", "shop/lander", "queue", "--once"], {
    ...h.vars,
    HMU_WORKER_ANY_OS: "1",
  });
  h.out.take();
  return status;
}

/** The builder: the first Run writes first.txt; a Run that finds it returns the result unchanged. */
const builder = (dir: string) =>
  agent(
    dir,
    "builder",
    `if [ -f first.txt ]; then
  echo unchanged > "$(dirname "$HMU_RUN_REPORT")/unchanged"
  echo "The landed page already does what the group review asks." > "$HMU_RUN_REPORT"
else
  echo first > first.txt
fi`,
  );

/**
 * The deterministic reviewer. A first review passes. The review of the landed candidate
 * keeps what it saw and passes only when its prompt carries the exact group review remark,
 * its checkout holds the landed file and its diff is that change alone.
 */
const reviewer = (dir: string) =>
  agent(
    dir,
    "reviewer",
    `case "$1" in
*"already landed"*) ;;
*) printf '%s' '${MET}' > "$HMU_RUN_VERDICT"; exit 0 ;;
esac
printf '%s' "$1" > "${dir}/landed-prompt.txt"
cp "$HMU_REVIEW_PATHS" "${dir}/landed-paths.jsonl"
cp "$HMU_REVIEW_DIFF" "${dir}/landed-diff"
cat first.txt > "${dir}/landed-first.txt"
case "$1" in *'${REMARK}'*) ;; *) exit 41 ;; esac
grep -q '"path":"first.txt"' "$HMU_REVIEW_PATHS" || exit 42
grep -q '^+first' "$HMU_REVIEW_DIFF" || exit 43
if grep -q 'other.txt' "$HMU_REVIEW_PATHS"; then exit 44; fi
printf '%s' '${MET}' > "$HMU_RUN_VERDICT"`,
  );

/** Another Ticket's commit (other.txt) pushed onto the group branch of `origin`. */
function otherTicket(h: Harness, origin: string): string {
  const work = join(h.dir, "other");
  git(h.dir, ["clone", "--quiet", "--branch", BRANCH, "--", origin, work]);
  writeFileSync(join(work, "other.txt"), "other\n");
  git(work, ["add", "--all"]);
  git(work, ["commit", "--quiet", "-m", "Other\n\nTicket: blog#1"]);
  git(work, ["push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`]);
  return git(work, ["rev-parse", "HEAD"]);
}

/** The connected way up to the landed review; `rebuilt`: another Ticket lands first. */
async function landedReview(rebuilt: boolean) {
  const h = await Harness.start();
  const origin = await shop(h, builder(h.dir), [["test", "-f", "first.txt"]]);
  policyFor(h, "builder", builder(h.dir));
  await allow(h, "builder", "build-family");
  await ok(h, ["-p", "shop", "agent", "new", "reviewer", "--roles", "reviewer"]);
  await ok(h, ["agent", "enroll", "shop/reviewer"]);
  await ok(h, ["-p", "shop", "group", "add", "dev", "reviewer"]);
  await allow(h, "reviewer", "review-family");
  policyFor(h, "reviewer", reviewer(h.dir));
  for (const kind of ["repo", "profile"])
    await ok(h, ["--as", "shop/reviewer", "runner", "trust", kind, "web", "--yes"]);
  group(h);
  await enrollQueue(h, origin);
  // The Queue makes the group branch; the Ticket is built, reviewed and accepted.
  expect(await queue(h)).toBe(EXIT_OK);
  expect((await pass(h))[0]).toBe(EXIT_OK);
  expect((await info(h)).state).toBe("review");
  expect((await passAs(h, "shop/reviewer"))[0]).toBe(EXIT_OK);
  const accepted = await info(h);
  // Accepted, and admitted to the Queue at once.
  expect(["accepted", "queue"]).toContain(String(accepted.state));
  const candidate = String(accepted.accepted_candidate);
  const head = String(((accepted.runs as Json[]).find((r) => r.id === candidate) as Json).head_sha);
  const other = rebuilt ? otherTicket(h, origin) : undefined;
  // The Queue lands it on the group branch.
  expect(await queue(h)).toBe(EXIT_OK);
  expect((await info(h)).state).toBe("done");
  expect(g(h, origin, "show", `${BRANCH}:first.txt`)).toBe("first");
  const tip = g(h, origin, "rev-parse", `refs/heads/${BRANCH}`);
  let inBranch = true;
  try {
    g(h, origin, "merge-base", "--is-ancestor", head, tip);
  } catch {
    inBranch = false;
  }
  // Its result ref is deleted.
  const refs = results(origin)
    .map(([ref]) => ref)
    .filter((ref) => ref !== `refs/heads/${BRANCH}`);
  expect(refs.length).toBeGreaterThan(0);
  for (const ref of refs) g(h, origin, "update-ref", "-d", ref);
  // Group review sends it back from Done.
  withDb(h, (c) => {
    const landed = [{ ticket: "site#1", files: ["first.txt"] }];
    const problems = [{ file: "first.txt", why: PROBLEM }];
    sendBackTx(c, { id: "G1", code: "g1" }, "review", tip, problems, landed, "A", Date.now());
  });
  expect((await info(h)).state).toBe("ready");
  // The builder returns the same candidate unchanged.
  const [code, out] = await pass(h);
  expect(code).toBe(EXIT_OK);
  expect(out).toContain("ended with the code unchanged");
  const back = await info(h);
  expect(back.state).toBe("review");
  expect(back.candidate).toBe(candidate);
  // The actual review Runner reviews the landed change.
  const [rcode] = await passAs(h, "shop/reviewer");
  return { h, origin, rcode, head, tip, other, inBranch, candidate };
}

/**
 * The Ticket as the server shows it once the landed review ended: accepted with the same
 * candidate, by two done review Runs of it (the first review and the landed one), each with
 * the deterministic reviewer's verdict.
 */
async function reviewed(h: Harness, candidate: string): Promise<Json> {
  const t = await info(h);
  expect(["accepted", "queue"]).toContain(String(t.state));
  expect(t.accepted_candidate).toBe(candidate);
  const reviews = (t.runs as Json[]).filter(
    (r) => r.purpose === "review" && r.candidate === candidate,
  );
  expect(reviews.map((r) => r.state)).toEqual(["done", "done"]);
  for (const r of reviews) {
    const criteria = (r.verdict as Json).criteria as Json[];
    expect(criteria[0]).toMatchObject({ id: "c1", outcome: "met" });
  }
  return t;
}

test("a returned unchanged candidate whose commit landed is reviewed on the group branch", async () => {
  const w = await landedReview(false);
  expect(w.rcode).toBe(EXIT_OK);
  expect(w.inBranch).toBe(true);
  const prompt = readFileSync(join(w.h.dir, "landed-prompt.txt"), "utf8");
  expect(prompt).toContain(REMARK);
  expect(prompt).toContain("This candidate is unchanged and already landed.");
  expect(readFileSync(join(w.h.dir, "landed-first.txt"), "utf8").trim()).toBe("first");
  expect(readFileSync(join(w.h.dir, "landed-diff"), "utf8")).toContain("+first");
  await reviewed(w.h, w.candidate);
});

test("a candidate that landing rebuilt is reviewed as its landing range", async () => {
  const w = await landedReview(true);
  expect(w.rcode).toBe(EXIT_OK);
  // Landing gave the change a new commit on top of the other Ticket's.
  expect(w.inBranch).toBe(false);
  expect(g(w.h, w.origin, "rev-parse", `${w.tip}^`)).toBe(String(w.other));
  const prompt = readFileSync(join(w.h.dir, "landed-prompt.txt"), "utf8");
  expect(prompt).toContain(REMARK);
  expect(prompt).toContain(`to the landed commit ${w.tip}`);
  const diff = readFileSync(join(w.h.dir, "landed-diff"), "utf8");
  expect(diff).toContain("+first");
  expect(diff).not.toContain("other.txt");
  await reviewed(w.h, w.candidate);
});
