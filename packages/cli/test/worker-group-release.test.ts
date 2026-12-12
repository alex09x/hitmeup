/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker's group release: one Run per waiting group, given the project's
// rules, the group's Requests and issues and the steps already recorded; the
// agent's answer becomes the server's report (success, or failure with the
// reason). A Run another machine holds is not started, and a failed or
// unreadable run is reported as a failure, never repeated by the worker.

import { expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@hitmeup/client";
import { Stop } from "../src/host-stop.ts";
import {
  parseAnswer,
  releaseGroup,
  releasePrompt,
  serveGroupReleases,
} from "../src/worker-group-release.ts";
import { runGroupReleases } from "../src/worker-group-release-run.ts";
import { fileRecords } from "../src/worker-release-record.ts";

type Json = Record<string, unknown>;

const JOB = {
  project: "shop",
  project_id: "P1",
  code: "g1",
  branch: "hmu/group/g1",
  merge_sha: "b".repeat(40),
  pr_url: "https://github.com/Acme/Shop/pull/5",
  attempt: 1,
  run_limit_s: 600,
  requests: [{ code: "site", title: "Landing page", issue_number: 41 }],
  issues: [41],
  steps: [] as { name: string; detail: string }[],
  rules: { revision: 1, text: "Release: bump the version, CHANGELOG, tag.", keys: [] },
};

/** A client that answers the three release calls and records what was sent. */
function server(jobs: Json[], held = false) {
  const sent: { method: string; path: string; body?: unknown }[] = [];
  const c = {
    async call(method: string, path: string, opts?: { body?: unknown }) {
      sent.push({ method, path, body: opts?.body });
      if (path === "/v1/worker/group-release-jobs") return { items: jobs };
      if (path.endsWith("/release/start")) return { applied: !held, state: "releasing" };
      return { applied: true, state: "done" };
    },
  } as unknown as Client;
  const reports = () => sent.filter((s) => s.path.endsWith("/groups/g1/release"));
  return { c, sent, reports };
}

const ANSWER = JSON.stringify({
  ok: true,
  steps: [{ name: "tag", detail: "v1.2.0" }],
});

test("c1: the release Run gets the rules, the Requests, the issues and the release role's limit", async () => {
  const s = server([JOB]);
  const seen: { prompt: string; timeoutS: number }[] = [];
  const n = await serveGroupReleases(s.c, async (prompt, timeoutS) => {
    seen.push({ prompt, timeoutS });
    return { text: `Done.\n${ANSWER}` };
  });
  expect(n).toBe(1);
  expect(seen).toHaveLength(1);
  expect(seen[0]?.timeoutS).toBe(600);
  for (const w of ["bump the version", "[site] (issue #41) Landing page", "#41", "g1"])
    expect(seen[0]?.prompt).toContain(w);
});

test("c2: a successful answer is reported as success with its steps", async () => {
  const s = server([JOB]);
  await serveGroupReleases(s.c, async () => ({ text: ANSWER }));
  expect(s.reports().map((r) => r.body)).toEqual([
    { attempt: 1, ok: true, steps: [{ name: "tag", detail: "v1.2.0" }] },
  ]);
  // c2: the claim names the listed attempt, the server's fence.
  expect(s.sent.find((x) => x.path.endsWith("/release/start"))?.body).toEqual({ attempt: 1 });
});

test("c3: a failed release is reported with the reason and the steps done; it is asked once", async () => {
  const s = server([JOB]);
  let runs = 0;
  await serveGroupReleases(s.c, async () => {
    runs += 1;
    return {
      text: JSON.stringify({
        ok: false,
        steps: [{ name: "version bump", detail: "1.4.0" }],
        why: "The rollout host refused the key.",
      }),
    };
  });
  expect(runs).toBe(1);
  expect(s.reports()[0]?.body).toEqual({
    attempt: 1,
    ok: false,
    steps: [{ name: "version bump", detail: "1.4.0" }],
    why: "The rollout host refused the key.",
  });
});

test("c3: an agent that fails, or answers with no JSON, is a failed release with the reason", async () => {
  for (const run of [
    async () => ({ text: "", failed: "timed out" }),
    async () => ({ text: "all good" }),
    async () => {
      throw new Error("no agent");
    },
  ]) {
    const s = server([JOB]);
    await serveGroupReleases(s.c, run);
    const body = s.reports()[0]?.body as Json;
    expect(body.ok).toBe(false);
    expect(String(body.why).length).toBeGreaterThan(10);
  }
});

test("a group another Run holds is not started", async () => {
  const s = server([JOB], true);
  let runs = 0;
  const n = await serveGroupReleases(s.c, async () => {
    runs += 1;
    return { text: ANSWER };
  });
  expect([n, runs, s.reports().length]).toEqual([0, 0, 0]);
});

test("c10: a retry's prompt lists the recorded steps as done and asks to verify every step outside", () => {
  const p = releasePrompt({
    ...JOB,
    attempt: 2,
    steps: [{ name: "version bump", detail: "1.4.0" }],
  });
  expect(p).toContain("do NOT repeat them");
  expect(p).toContain("- version bump: 1.4.0");
  for (const w of [
    "cut off",
    "not recorded",
    "git tag",
    "GitHub Release",
    "binaries",
    "repeat none",
  ])
    expect(p).toContain(w);
  // Attempt 1 is as it was: no retry section, no check section.
  const first = releasePrompt(JOB);
  expect(first).not.toContain("do NOT repeat");
  expect(first).not.toContain("This is attempt");
  expect(first).toEndWith("- ok is true only when every step the rules ask for is done.\n");
});

test("the answer must say why a release failed", () => {
  expect(parseAnswer('{"ok": false}')).toBe("a failed release names no reason");
  expect(parseAnswer("nothing")).toBe("the answer holds no JSON object");
  expect(parseAnswer('{"ok": true}')).toEqual({ ok: true, steps: [] });
});

const withEntries = (text: string, entries: unknown[]) => ({
  ...JOB,
  rules: { revision: 1, text, keys: ["ops"], entries },
});

test("c1: the knowledge-base entries the rules name are resolved and reach the agent's prompt", async () => {
  const s = server([JOB]);
  const prompts: string[] = [];
  await serveGroupReleases(
    s.c,
    async (p) => {
      prompts.push(p);
      return { text: ANSWER };
    },
    undefined,
    undefined,
    undefined,
    async (j) => ({
      ...j,
      rules: {
        ...(j.rules as object),
        text: "See ops.",
        keys: ["ops"],
        entries: [{ key: "ops", status: "found", text: "Bump the version and tag it." }],
      },
    }),
  );
  expect(prompts[0]).toContain("Bump the version and tag it.");
  expect(prompts[0]).toContain("### ops");
});

test("managed group release uses the worker file and starts no process without a command", async () => {
  const config = mkdtempSync(join(tmpdir(), "hmu-release-source-"));
  try {
    const worker = join(config, "worker");
    // Owner-only, as the worker makes it: the release records are saved there too.
    mkdirSync(worker, { mode: 0o700 });
    const routing = join(worker, "routing.json");
    const job = { ...JOB, rules: { ...JOB.rules, keys: ["release-runbook", "checks"] } };
    const s = server([job]);
    writeFileSync(routing, "{}");
    const spawn = spyOn(Bun, "spawn");
    try {
      await runGroupReleases(
        s.c,
        config,
        () => undefined,
        undefined,
        () => {},
      );
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      spawn.mockRestore();
    }
    const why = String((s.reports()[0]?.body as Json).why);
    for (const key of job.rules.keys)
      expect(why).toContain(`${key}: no rules source command is set on this machine`);

    const kb = join(config, "kb");
    writeFileSync(
      kb,
      '#!/bin/sh\n[ "$1" = get ] && [ "$#" -eq 2 ] || exit 2\necho "missing from source: $2" >&2\nexit 1\n',
    );
    chmodSync(kb, 0o755);
    writeFileSync(routing, JSON.stringify({ rules_command: [kb, "get"] }));
    const configured = server([job]);
    await runGroupReleases(
      configured.c,
      config,
      () => undefined,
      undefined,
      () => {},
    );
    const reported = String((configured.reports()[0]?.body as Json).why);
    for (const key of job.rules.keys) expect(reported).toContain(`missing from source: ${key}`);
  } finally {
    rmSync(config, { recursive: true, force: true });
  }
});

const entry = (key: string, text: string) => ({ key, status: "found", text });

test("c1: setting on gives one Run with every named entry, however the rules text reads", async () => {
  const s = server([
    withEntries("Write tests.", [entry("ops", "Keep files short."), entry("ver", "Nothing here.")]),
  ]);
  const prompts: string[] = [];
  const n = await serveGroupReleases(s.c, async (p) => {
    prompts.push(p);
    return { text: ANSWER };
  });
  expect([n, prompts.length]).toEqual([1, 1]);
  for (const w of ["### ops", "Keep files short.", "Nothing here."])
    expect(prompts[0]).toContain(w);
});

test("c3: one missing entry of two starts no Run: the group waits with the key named", async () => {
  const job = {
    ...JOB,
    rules: {
      revision: 1,
      // The text talks about a release; it does not matter, the entry is missing.
      text: "Release: bump the version, CHANGELOG, tag.",
      keys: ["ops", "ver"],
      entries: [entry("ops", "Tag it."), { key: "ver", status: "missing", reason: "kb failed" }],
    },
  };
  const s = server([job]);
  let runs = 0;
  await serveGroupReleases(s.c, async () => {
    runs += 1;
    return { text: ANSWER };
  });
  const body = s.reports()[0]?.body as Json;
  expect([runs, body.ok]).toEqual([0, false]);
  expect(String(body.why)).toContain("ver");
  expect(String(body.why)).not.toContain("ops");
});

test("c3: named keys that were never fetched are missing too: no Run", async () => {
  const s = server([{ ...JOB, rules: { revision: 1, text: "", keys: ["ops"] } }]);
  let runs = 0;
  await serveGroupReleases(s.c, async () => {
    runs += 1;
    return { text: ANSWER };
  });
  const body = s.reports()[0]?.body as Json;
  expect([runs, body.ok, String(body.why).includes("ops")]).toEqual([0, false, true]);
});

test("c4: setting off lists no job (rules text with CHANGELOG included): nothing starts", async () => {
  // The server lists a group for release only when the project's setting is on.
  const s = server([]);
  let runs = 0;
  const n = await serveGroupReleases(s.c, async () => {
    runs += 1;
    return { text: ANSWER };
  });
  expect([n, runs, s.sent.map((x) => x.path)]).toEqual([0, 0, ["/v1/worker/group-release-jobs"]]);
});

test("c3: the Run uses the job of its claim, with the steps recorded up to it", async () => {
  const sent: string[] = [];
  const c = {
    async call(_m: string, path: string) {
      if (path.endsWith("/release/start"))
        return {
          applied: true,
          state: "releasing",
          job: {
            code: "g1",
            branch: "hmu/group/g1",
            merge_sha: null,
            pr_url: null,
            attempt: 2,
            requests: JOB.requests,
            issues: JOB.issues,
            steps: [{ name: "version bump", detail: "1.4.0" }],
          },
        };
      sent.push(path);
      return { applied: true, state: "done" };
    },
  } as unknown as Client;
  let prompt = "";
  // The list the worker holds is older: attempt 1, no steps.
  await releaseGroup(c, JOB, async (p) => {
    prompt = p;
    return { text: ANSWER };
  });
  expect(prompt).toContain("- version bump: 1.4.0");
  expect(prompt).toContain("attempt 2");
});

test("c1: on a drain no new group is claimed; an agent that ends inside its grace is reported as usual", async () => {
  const config = mkdtempSync(join(tmpdir(), "hmu-release-grace-"));
  try {
    const s = server([JOB, { ...JOB, code: "g2" }]);
    const stop = new Stop(false);
    await runGroupReleases(
      s.c,
      config,
      () => undefined,
      stop,
      () => {},
      {
        bounds: { graceMs: 5_000, cancelWaitMs: 100, reportMs: 100 },
        resolve: async (j) => j,
        agent: async () => {
          stop.drain();
          await Bun.sleep(30);
          return { text: ANSWER };
        },
      },
    );
    expect(s.sent.filter((x) => x.path.endsWith("/release/start"))).toHaveLength(1);
    expect(s.reports().map((r) => r.body)).toEqual([
      { attempt: 1, ok: true, steps: [{ name: "tag", detail: "v1.2.0" }] },
    ]);
    expect(fileRecords(config).list()).toEqual([]);
  } finally {
    rmSync(config, { recursive: true, force: true });
  }
});

test("releaseGroup says whether a report was sent", async () => {
  const s = server([JOB]);
  const ran = await releaseGroup(s.c, { ...JOB, steps: [] }, async () => ({ text: ANSWER }));
  expect(ran).toBe(true);
});
