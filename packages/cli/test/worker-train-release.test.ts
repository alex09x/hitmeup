/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker's release of a train: the train job gets its own prompt (one
// version, one CHANGELOG section naming every Request, one tag, one GitHub
// Release, one package, the train's repository and no other), the answer's
// version, tag and changelog go to the train routes, and a success the server
// refuses is reported as a failure with the server's reason.

import { expect, test } from "bun:test";
import { type Client, ClientError, ServerError } from "@hitmeup/client";
import { serveGroupReleases } from "../src/worker-group-release.ts";
import { memoryRecords, sendInterrupted } from "../src/worker-release-record.ts";
import { type TrainJob, trainPrompt } from "../src/worker-train-prompt.ts";

type Json = Record<string, unknown>;

const JOB: TrainJob = {
  kind: "train",
  project: "shop",
  project_id: "P1",
  code: "t1",
  attempt: 1,
  repo: "web",
  github: "https://github.com/Acme/Web",
  run_limit_s: 600,
  groups: [
    {
      code: "g1",
      branch: "hmu/group/g1",
      merge_sha: "b".repeat(40),
      pr_url: "https://github.com/Acme/Web/pull/5",
      requests: [{ code: "site", title: "Landing page", issue_number: 41 }],
    },
    {
      code: "g2",
      branch: "hmu/group/g2",
      merge_sha: "c".repeat(40),
      pr_url: null,
      requests: [
        { code: "shop", title: "Shop page", issue_number: 42 },
        { code: "cart", title: "Cart", issue_number: null },
      ],
    },
  ],
  issues: [41, 42],
  steps: [],
  rules: {
    revision: 1,
    text: "Release: version, CHANGELOG, tag, GitHub Release, package.",
    keys: [],
  },
};

const ANSWER = {
  ok: true,
  steps: [{ name: "tag", detail: "v1.4.0" }],
  version: "1.4.0",
  tag: "v1.4.0",
  changelog: "## 1.4.0\n- site, shop, cart",
};

/** A client for the release calls; `refuse` makes the first success report a 422 work rule refusal. */
function server(jobs: Json[], refuse = false) {
  const sent: { path: string; body?: unknown }[] = [];
  let refused = false;
  const c = {
    async call(_method: string, path: string, opts?: { body?: unknown }) {
      sent.push({ path, body: opts?.body });
      if (path === "/v1/worker/group-release-jobs") return { items: jobs };
      if (path.endsWith("/release/start")) return { applied: true, state: "releasing" };
      if (refuse && !refused && (opts?.body as Json).ok === true) {
        refused = true;
        const e = ServerError.parse({
          code: "work.move_refused",
          message: "The tag v2-1.4.0 does not match the version 1.4.0.",
          status: 422,
        });
        throw ClientError.fromServer(e);
      }
      return { applied: true, state: "done" };
    },
  } as unknown as Client;
  return { c, sent };
}

test("c14: the train prompt asks for one version, CHANGELOG section, tag, GitHub Release and package in the train's repository", () => {
  const p = trainPrompt(JOB);
  for (const w of [
    "one version",
    "one CHANGELOG section",
    "one git tag",
    "one GitHub Release",
    "one package",
    "# Repository",
    "`web` (https://github.com/Acme/Web) and in no other",
    "[site] (issue #41) Landing page",
    "[cart] Cart",
    "Group g2 (branch hmu/group/g2)",
    "site, shop, cart",
    '"version"',
    '"changelog"',
    "Release: version, CHANGELOG, tag, GitHub Release, package.",
  ])
    expect(p).toContain(w);
  // No destination of a particular installation is named.
  for (const w of ["prod.codes", "EB-1A", "Zenodo", "hitmeup.sh"]) expect(p).not.toContain(w);
  // A train with no repository says so and falls back to the rules.
  const none = trainPrompt({ ...JOB, repo: null, github: null });
  expect(none).toContain("names no repository");
  expect(none).toContain("the repository the project's rules name");
});

test("c14: the worker runs a train job with the train prompt and reports version, tag and changelog on the train routes", async () => {
  const s = server([JOB]);
  const prompts: string[] = [];
  const n = await serveGroupReleases(s.c, async (prompt, timeoutS) => {
    prompts.push(`${timeoutS} ${prompt}`);
    return { text: `Done.\n${JSON.stringify(ANSWER)}` };
  });
  expect(n).toBe(1);
  expect(prompts[0]?.startsWith("600 ")).toBe(true);
  expect(prompts[0]).toContain("Release train t1");
  expect(s.sent.map((x) => x.path)).toEqual([
    "/v1/worker/group-release-jobs",
    "/v1/worker/projects/P1/trains/t1/release/start",
    "/v1/worker/projects/P1/trains/t1/release",
  ]);
  expect(s.sent[1]?.body).toEqual({ attempt: 1 });
  expect(s.sent[2]?.body).toEqual({ attempt: 1, ...ANSWER });
});

test("c14: a success the server refuses is reported as a failure with the server's reason and the same steps", async () => {
  const s = server([JOB], true);
  const said: string[] = [];
  const answer = { ...ANSWER, tag: "v2-1.4.0" };
  await serveGroupReleases(
    s.c,
    async () => ({ text: JSON.stringify(answer) }),
    (line) => said.push(line),
  );
  const reports = s.sent.filter((x) => x.path.endsWith("/trains/t1/release"));
  expect(reports.map((r) => (r.body as Json).ok)).toEqual([true, false]);
  expect(reports[1]?.body).toEqual({
    attempt: 1,
    ok: false,
    steps: ANSWER.steps,
    why: "The server refused the release's success: The tag v2-1.4.0 does not match the version 1.4.0.",
  });
  expect(said.join("\n")).toContain("does not match the version");
});

test("c14: a group job next to the train job keeps the group routes and prompt", async () => {
  const group = {
    kind: "group",
    project: "shop",
    project_id: "P1",
    code: "g7",
    branch: "hmu/group/g7",
    merge_sha: null,
    pr_url: null,
    attempt: 1,
    requests: [{ code: "old", title: "Old", issue_number: null }],
    issues: [],
    steps: [],
  };
  const s = server([group, JOB]);
  const prompts: string[] = [];
  await serveGroupReleases(s.c, async (prompt) => {
    prompts.push(prompt);
    return { text: JSON.stringify(ANSWER) };
  });
  expect(s.sent.map((x) => x.path).filter((p) => p.endsWith("/start"))).toEqual([
    "/v1/worker/projects/P1/groups/g7/release/start",
    "/v1/worker/projects/P1/trains/t1/release/start",
  ]);
  expect(prompts[0]).toContain("Group g7");
  expect(prompts[1]).toContain("Release train t1");
});

test("an interruption record of a train is sent on the train route", async () => {
  const s = server([]);
  const records = memoryRecords();
  const rec = {
    project_id: "P1",
    project: "shop",
    code: "t1",
    attempt: 2,
    at: 1,
    kind: "train" as const,
  };
  records.save(rec);
  expect(await sendInterrupted(s.c, rec, 1_000)).toBe("answered");
  expect(s.sent[0]).toEqual({
    path: "/v1/worker/projects/P1/trains/t1/release",
    body: { attempt: 2, ok: false, interrupted: true, steps: [] },
  });
});
