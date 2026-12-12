/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue lands the result of a group merge Run (no Rust counterpart): a
// fast-forward onto the group branch with a lease on the head the Run started
// from; a branch that moved is reported stale and nothing is pushed; a result
// with other parents is refused. The branches pass does it first, reports how
// far the branch is behind afterwards, and reports a conflict of the sync to
// the server; a server without the merge routes is skipped quietly. A real
// Run (a scripted agent) makes each result.

import { expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClientError } from "@hitmeup/client";
import { makeBranches } from "../src/queue-branches.ts";
import { clip, landMerges } from "../src/queue-merges.ts";
import type { RunnerConfig } from "../src/runner-config.ts";
import type { MergeOutcome } from "../src/runner-group-merge.ts";
import { BRANCH, mergeWith, type Stand, stand } from "./group-merge-support.ts";

setDefaultTimeout(60_000);

type Json = Record<string, unknown>;
type Ok = Extract<MergeOutcome, { status: "ok" }>;

/** The Run that keeps the group's version of shared.txt, and the one that keeps both. */
const GROUP = "printf 'group\\n' > shared.txt";
const BOTH = "printf 'group\\nbase\\n' > shared.txt";
const WHO = ["-c", "user.name=Fixture", "-c", "user.email=f@example.invalid"];

async function run(s: Stand, body: string): Promise<Ok> {
  const o = await mergeWith(s, body);
  if (o.status !== "ok") throw new Error(`the Run failed: ${o.reason}`);
  return o;
}

const ready = (o: Ok): Json => ({
  project: "shop",
  group: "G1",
  branch: BRANCH,
  base: "main",
  old_head: o.old_head,
  base_sha: o.base_sha,
  head_sha: o.head_sha,
  ref: o.ref,
  checks: [],
});

/** A commit on `from` made in the store (under no ref). */
const commitOn = (s: Stand, from: string, parents: string[], text: string) =>
  s.s(...WHO, "commit-tree", `${from}^{tree}`, ...parents.flatMap((p) => ["-p", p]), "-m", text);

/** The Queue's side: a server that lists `items` and notes every report. */
function queue(
  s: Stand,
  items: Json[],
  extra: (path: string) => Json | undefined = () => undefined,
) {
  const state = join(s.dir, "queue-state");
  mkdirSync(state, { recursive: true });
  const sent: { path: string; body: Json }[] = [];
  const said: string[] = [];
  const call = async (path: string, body: unknown) => {
    sent.push({ path, body: body as Json });
    const e = extra(path);
    if (e !== undefined) return e;
    if (path === "/q/merges") return { repo: { name: "web", url: s.origin, base: "main" }, items };
    return { applied: true };
  };
  const o = { cfg: s.cfg, state, repo: "web", root: "/q", call, say: (t: string) => said.push(t) };
  const landed: string[] = [];
  const land = async () => {
    const n = await landMerges(o, async (d) => {
      landed.push(d.code);
    });
    return n;
  };
  return {
    o,
    sent,
    said,
    landed,
    land,
    landing: () => sent.filter((x) => x.path.endsWith("/landing")),
  };
}

test("c5: a resolution that keeps the group version in full lands as a fast-forward with parents [old head, base]", async () => {
  const s = stand();
  const head = s.o("rev-parse", BRANCH);
  const base = s.o("rev-parse", "main");
  const o = await run(s, GROUP);
  // The merge tree is the old head's tree, and it is still the two-parent merge.
  expect(s.s("rev-parse", `${o.head_sha}^{tree}`)).toBe(s.s("rev-parse", `${head}^{tree}`));
  expect(s.s("rev-list", "--parents", "-n", "1", o.head_sha)).toBe(`${o.head_sha} ${head} ${base}`);
  const q = queue(s, [ready(o)]);
  expect(await q.land()).toBe(1);
  expect(q.landed).toEqual(["G1"]);
  expect(s.o("rev-parse", BRANCH)).toBe(o.head_sha);
  expect(s.o("rev-list", "--parents", "-n", "1", BRANCH)).toBe(`${o.head_sha} ${head} ${base}`);
  expect(s.o("merge-base", "--is-ancestor", head, BRANCH)).toBe("");
  expect(s.o("rev-parse", "main")).toBe(base);
  expect(q.landing()).toEqual([
    {
      path: "/q/merges/G1/landing",
      body: { repo: "web", landing: { status: "landed", head_sha: o.head_sha } },
    },
  ]);
});

test("c6: a result whose parents are not [old head, base] is refused and not pushed", async () => {
  const s = stand();
  const head = s.o("rev-parse", BRANCH);
  const base = s.o("rev-parse", "main");
  const o = await run(s, BOTH);
  for (const parents of [[base, head], [head], [base]]) {
    const bad = commitOn(s, o.head_sha, parents, "wrong parents");
    s.s("update-ref", o.ref, bad);
    const q = queue(s, [ready({ ...o, head_sha: bad })]);
    expect(await q.land()).toBe(0);
    expect(s.o("rev-parse", BRANCH)).toBe(head);
    const [sent] = q.landing();
    expect(sent?.body.landing).toMatchObject({ status: "refused", head_sha: bad });
    expect(String((sent?.body.landing as Json).reason)).toContain("parents");
  }
  // A ref that names another commit than the Run reported is refused too.
  s.s("update-ref", o.ref, o.head_sha);
  const q = queue(s, [ready({ ...o, head_sha: base })]);
  await q.land();
  expect(s.o("rev-parse", BRANCH)).toBe(head);
  expect((q.landing()[0]?.body.landing as Json).status).toBe("refused");
});

test("a consolidation is stale when the source branch moves before landing", async () => {
  const s = stand();
  const head = s.o("rev-parse", BRANCH);
  const source = "hmu/group/g2";
  s.o("update-ref", `refs/heads/${source}`, s.o("rev-parse", "main"));
  s.claim.job = { ...s.job, base: source, consolidation: true, repo_base: "main" };
  const o = await run(s, BOTH);
  const moved = commitOn(s, o.base_sha, [o.base_sha], "more source work");
  s.s("push", s.origin, `${moved}:refs/heads/${source}`);
  const q = queue(s, [{ ...ready(o), base: source, consolidation: true }]);
  expect(await q.land()).toBe(0);
  expect(s.o("rev-parse", BRANCH)).toBe(head);
  expect(q.landing()[0]?.body.landing).toEqual({ status: "stale", head_sha: o.head_sha });
});

test("a consolidation with the source already contained lands without a new commit", async () => {
  const s = stand();
  const head = s.o("rev-parse", BRANCH);
  const source = "hmu/group/g2";
  s.o("update-ref", `refs/heads/${source}`, head);
  s.claim.job = { ...s.job, base: source, consolidation: true, repo_base: "main" };
  const o = await run(s, "exit 99");
  expect(o.head_sha).toBe(head);
  const q = queue(s, [{ ...ready(o), base: source, consolidation: true }]);
  expect(await q.land()).toBe(1);
  expect(q.landing()[0]?.body.landing).toEqual({ status: "landed", head_sha: head });
  expect(q.landed).toEqual([]);
});

test("c6: the push is a fast-forward with a lease on the old head", async () => {
  const s = stand();
  const head = s.o("rev-parse", BRANCH);
  const o = await run(s, BOTH);
  const trace = join(s.dir, "trace.log");
  writeFileSync(trace, "");
  process.env.GIT_TRACE = trace;
  try {
    const cfg = { ...s.cfg, git_env: [...s.cfg.git_env, "GIT_TRACE"] } as RunnerConfig;
    const q = queue(s, [ready(o)]);
    expect(await landMerges({ ...q.o, cfg }, async () => {})).toBe(1);
  } finally {
    delete process.env.GIT_TRACE;
  }
  const pushes = readFileSync(trace, "utf8")
    .split("\n")
    .filter((l) => / push /.test(l));
  expect(pushes).toHaveLength(1);
  expect(pushes[0]).toContain(`force-with-lease=refs/heads/${BRANCH}:${head}`);
  expect(pushes[0]).toContain(`${o.head_sha}:refs/heads/${BRANCH}`);
  expect(pushes[0]).not.toMatch(/--force(?!-)/);
  expect(pushes[0]).not.toContain(`+${o.head_sha}`);
  expect(s.o("merge-base", "--is-ancestor", head, BRANCH)).toBe("");
});

test("c6: a branch that moved before the push gets no push, and the result is reported stale", async () => {
  const s = stand();
  const head = s.o("rev-parse", BRANCH);
  const o = await run(s, BOTH);
  const moved = commitOn(s, head, [head], "moved");
  s.s("push", s.origin, `${moved}:refs/heads/${BRANCH}`);
  const q = queue(s, [ready(o)]);
  expect(await q.land()).toBe(0);
  expect(s.o("rev-parse", BRANCH)).toBe(moved);
  expect(q.landing()[0]?.body.landing).toEqual({ status: "stale", head_sha: o.head_sha });
  expect(q.said.join("\n")).toContain("moved since the merge Run started");
});

test("c6: a lease push the remote refuses because the branch moved meanwhile is stale, not refused", async () => {
  const s = stand();
  const head = s.o("rev-parse", BRANCH);
  const o = await run(s, BOTH);
  const moved = commitOn(s, head, [head], "moved");
  // The branch moves between the Queue's read and the update of its ref (inside the push).
  s.s("push", s.origin, `${moved}:refs/heads/elsewhere`);
  const hook = join(s.origin, "hooks", "pre-receive");
  // (git forbids ref updates inside the push's quarantine, so the hook leaves it first.)
  const out = "unset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES";
  writeFileSync(hook, `#!/bin/sh\n${out}\ngit update-ref refs/heads/${BRANCH} ${moved}\n`);
  chmodSync(hook, 0o755);
  const q = queue(s, [ready(o)]);
  expect(await q.land()).toBe(0);
  expect(s.o("rev-parse", BRANCH)).toBe(moved);
  expect(q.landing()[0]?.body.landing).toEqual({ status: "stale", head_sha: o.head_sha });
});

test("c6: a push the remote refuses for another reason is refused with the reason", async () => {
  const s = stand();
  const head = s.o("rev-parse", BRANCH);
  const o = await run(s, BOTH);
  const hook = join(s.origin, "hooks", "pre-receive");
  writeFileSync(hook, "#!/bin/sh\necho 'protected branch' >&2\nexit 1\n");
  chmodSync(hook, 0o755);
  const q = queue(s, [ready(o)]);
  expect(await q.land()).toBe(0);
  expect(s.o("rev-parse", BRANCH)).toBe(head);
  const sent = q.landing()[0]?.body.landing as Json;
  expect(sent.status).toBe("refused");
  expect(String(sent.reason)).toContain("protected branch");
});

test("c6: a long supplementary-character refusal is clipped without splitting characters", async () => {
  const clipped = clip("😀".repeat(3000));
  expect(clipped).toBe("😀".repeat(1000));
  const s = stand();
  const head = s.o("rev-parse", BRANCH);
  const o = await run(s, BOTH);
  const hook = join(s.origin, "hooks", "pre-receive");
  writeFileSync(hook, `#!/bin/sh\necho '${"😀".repeat(3000)}' >&2\nexit 1\n`);
  chmodSync(hook, 0o755);
  const q = queue(s, [ready(o)]);
  expect(await q.land()).toBe(0);
  expect(s.o("rev-parse", BRANCH)).toBe(head);
  const sent = q.landing()[0]?.body.landing as Json;
  expect(sent.status).toBe("refused");
  const reason = String(sent.reason);
  expect(reason).toContain("😀");
  expect(reason.length).toBeLessThanOrEqual(2000);
  expect(reason).not.toMatch(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u,
  );
});

const notFound = () =>
  ClientError.fromServer({
    code: "not_found",
    message: "no such route",
    hint: "",
    retryable: false,
    refetch: false,
    retry_after_s: null,
    docs: "",
  } as never);

/** The branch pass of the Queue for group G1, on the stand's own origin and store. */
async function pass(
  s: Stand,
  items: Json[],
  extra: (path: string) => Json | undefined = () => undefined,
) {
  // The machine's git identity, as machineIdentity reads it (config given by environment).
  Object.assign(process.env, {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "Queue",
    GIT_CONFIG_KEY_1: "user.email",
    GIT_CONFIG_VALUE_1: "queue@example.invalid",
  });
  const q = queue(s, items, (path) => {
    if (path === "/q/branches")
      return {
        repo: { name: "web", url: s.origin, base: "main" },
        groups: [],
        made: [{ code: "G1", branch: BRANCH }],
      };
    return extra(path);
  });
  await makeBranches(q.o);
  return q;
}

test("c7: the branches pass lands the merge first, then reports how far the branch is behind", async () => {
  const s = stand();
  const o = await run(s, BOTH);
  const q = await pass(s, [ready(o)]);
  expect(q.sent.map((x) => x.path)).toEqual([
    "/q/merges",
    "/q/merges/G1/landing",
    "/q/branches/G1/behind",
    "/q/branches",
    "/q/branches/G1/behind",
  ]);
  expect(q.sent[2]?.body).toEqual({ repo: "web", behind: 0, base: "main", commit: o.base_sha });
  expect(s.o("rev-parse", BRANCH)).toBe(o.head_sha);
  expect(q.said.join("\n")).toContain("is merged into");
});

test("c7: a conflict the sync finds is reported to the server, and the branch stays as it was", async () => {
  const s = stand();
  const head = s.o("rev-parse", BRANCH);
  const q = await pass(s, []);
  expect(s.o("rev-parse", BRANCH)).toBe(head);
  expect(q.said.join("\n")).toContain("does not merge");
  expect(q.sent.filter((x) => x.path.endsWith("/conflict"))).toEqual([
    {
      path: "/q/branches/G1/conflict",
      body: { repo: "web", base: "main", branch: BRANCH, paths: ["shared.txt"] },
    },
  ]);
  const behind = q.sent.find((x) => x.path.endsWith("/behind"));
  expect(behind?.body).toMatchObject({ behind: 1, base: "main" });
});

test("c7: a server without the merge routes is skipped quietly", async () => {
  for (const error of [
    notFound,
    () => ClientError.protocol("HTTP 404 Not Found without an error body"),
  ]) {
    const s = stand();
    const head = s.o("rev-parse", BRANCH);
    const q = await pass(s, [], (path) => {
      if (path === "/q/merges" || path.endsWith("/conflict")) throw error();
      return undefined;
    });
    expect(s.o("rev-parse", BRANCH)).toBe(head);
    // Only the Queue's own line about the conflict: nothing about the missing routes.
    expect(q.said).toEqual(["G1: the base does not merge into hmu/group/g1; it is left as it was"]);
    expect(q.sent.map((x) => x.path)).toEqual([
      "/q/merges",
      "/q/branches",
      "/q/branches/G1/conflict",
      "/q/branches/G1/behind",
    ]);
  }
});
