/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The bounded drain of the group release lane, with short injected bounds: the
// record is written before the claim, an agent still running when the grace
// ends is cancelled and reported as interrupted, a hung agent, claim or report
// is dropped once the bound has passed, a hard stop cancels at once, and the
// next pass sends a kept record before it lists groups.

import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Client, ClientError } from "@hitmeup/client";
import { Stop } from "../src/host-stop.ts";
import { type ReleaseAgent, runGroupReleases } from "../src/worker-group-release-run.ts";
import type { ReleaseBounds } from "../src/worker-release-drain.ts";
import { fileRecords, type ReleaseRecord } from "../src/worker-release-record.ts";

type Json = Record<string, unknown>;
type Handler = (body: unknown) => Promise<unknown>;

const B: ReleaseBounds = { graceMs: 200, cancelWaitMs: 100, reportMs: 100 };
const SUM = B.graceMs + B.cancelWaitMs + B.reportMs;
const MARGIN = 400;
const never = new Promise<never>(() => {});

const JOB = {
  project: "shop",
  project_id: "P1",
  code: "g1",
  branch: "hmu/group/g1",
  merge_sha: null,
  pr_url: null,
  attempt: 3,
  run_limit_s: 600,
  requests: [{ code: "site", title: "Landing page", issue_number: 41 }],
  issues: [41],
  steps: [],
  rules: { revision: 1, text: "Tag it.", keys: [] },
};
const ANSWER = JSON.stringify({ ok: true, steps: [{ name: "tag", detail: "v1.2.0" }] });
const INTERRUPTED = { attempt: 3, ok: false, interrupted: true, steps: [] };

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
function config(): string {
  const c = mkdtempSync(join(tmpdir(), "hmu-release-drain-"));
  made.push(c);
  return c;
}
const saved = (c: string) => fileRecords(c).list();

const serverError = (code: string, status: number) =>
  ClientError.fromServer({
    code,
    message: "refused",
    hint: null,
    retryable: false,
    refetch: false,
    retry_after_s: null,
    docs: null,
    status,
  });

/** A client of the three release calls; each claim sees the records saved at its send. */
function fake(c: string, jobs: Json[], h: { claim?: Handler; report?: Handler } = {}) {
  const sent: { path: string; body: unknown; records: ReleaseRecord[] }[] = [];
  const client = {
    async call(_method: string, path: string, o?: { body?: unknown }) {
      sent.push({ path, body: o?.body, records: saved(c) });
      if (path === "/v1/worker/group-release-jobs") return { items: jobs };
      if (path.endsWith("/release/start"))
        return (h.claim ?? (async () => ({ applied: true, state: "releasing" })))(o?.body);
      return (h.report ?? (async () => ({ applied: true, state: "releasing" })))(o?.body);
    },
  } as unknown as Client;
  const claims = () => sent.filter((s) => s.path.endsWith("/release/start"));
  const reports = () => sent.filter((s) => s.path.endsWith("/release"));
  return { client, sent, claims, reports };
}

/** One lane run under `stop` with the scripted `agent`; its log, the names it took and its time. */
async function lane(c: string, client: Client, stop: Stop, agent: ReleaseAgent) {
  const log: string[] = [];
  const names: (string | undefined)[] = [];
  const t0 = Date.now();
  const n = await runGroupReleases(
    client,
    c,
    () => undefined,
    stop,
    (l) => log.push(l),
    {
      bounds: B,
      agent,
      resolve: async (j) => j,
      named: (id) => names.push(id),
    },
  );
  return { n, log: log.join("\n"), names, ms: Date.now() - t0 };
}

test("c2, c3: the record is saved before the claim; an agent past its grace is cancelled and reported interrupted", async () => {
  const c = config();
  const s = fake(c, [JOB]);
  const stop = new Stop(false);
  let atCancel: ReleaseRecord[] = [];
  let why = "";
  const r = await lane(c, s.client, stop, async (_p, _t, cancel) => {
    stop.drain();
    why = await cancel;
    atCancel = saved(c);
    return { text: "", failed: why };
  });
  expect(s.claims().map((x) => x.body)).toEqual([{ attempt: 3 }]);
  expect(s.claims()[0]?.records).toMatchObject([{ project_id: "P1", code: "g1", attempt: 3 }]);
  expect(atCancel).toMatchObject([{ code: "g1", attempt: 3 }]);
  expect(why).toContain("grace");
  expect(s.reports().map((x) => x.body)).toEqual([INTERRUPTED]);
  expect(saved(c)).toEqual([]);
  expect(r.ms).toBeGreaterThanOrEqual(B.graceMs - 5);
  expect(r.log).toContain(
    "the release of shop g1 was interrupted by the drain and will continue after the restart",
  );
  expect(r.names).toContain("shop g1");
});

test("c4: an agent that ignores its cancel and a report that never answers: the lane returns in the bound, the record stays", async () => {
  const c = config();
  const s = fake(c, [JOB], { report: () => never });
  const stop = new Stop(false);
  const r = await lane(c, s.client, stop, () => {
    stop.drain();
    return never;
  });
  expect(r.ms).toBeLessThan(SUM + MARGIN);
  expect(r.ms).toBeGreaterThanOrEqual(SUM - 5);
  expect(s.reports().map((x) => x.body)).toEqual([INTERRUPTED]);
  expect(saved(c)).toMatchObject([{ code: "g1", attempt: 3 }]);
  expect(r.log).toContain("was not answered");
});

test("c5: a drain during a claim that never answers sends the interrupted report of the record's attempt", async () => {
  const c = config();
  const stop = new Stop(false);
  let ran = 0;
  const s = fake(c, [JOB, { ...JOB, code: "g2" }], {
    claim: () => {
      stop.drain();
      return never;
    },
    report: () => never,
  });
  const r = await lane(c, s.client, stop, async () => {
    ran += 1;
    return { text: ANSWER };
  });
  expect(ran).toBe(0);
  expect(r.ms).toBeLessThan(B.reportMs + MARGIN);
  expect(s.claims()).toHaveLength(1);
  expect(s.reports().map((x) => x.body)).toEqual([INTERRUPTED]);
  expect(saved(c)).toMatchObject([{ code: "g1", attempt: 3 }]);
});

test("c12: a hard stop ends the agent at once, claims nothing more and reports within the bounds", async () => {
  const c = config();
  const s = fake(c, [JOB, { ...JOB, code: "g2" }]);
  const stop = new Stop(false);
  let cancelledAfter = -1;
  const r = await lane(c, s.client, stop, (_p, _t, cancel) => {
    const t0 = Date.now();
    void cancel.then(() => {
      cancelledAfter = Date.now() - t0;
    });
    // What the SIGTERM listener of the worker's Stop calls.
    stop.trigger();
    return never;
  });
  expect(cancelledAfter).toBeGreaterThanOrEqual(0);
  expect(cancelledAfter).toBeLessThan(B.graceMs);
  expect(r.ms).toBeLessThan(B.cancelWaitMs + B.reportMs + MARGIN);
  expect(s.claims()).toHaveLength(1);
  expect(s.reports().map((x) => x.body)).toEqual([INTERRUPTED]);
  expect(saved(c)).toEqual([]);
  expect(r.log).toContain("the release of shop g1 was interrupted by the worker's stop");
});

const rec = (code: string, attempt: number, at = Date.now()): ReleaseRecord => ({
  project_id: "P1",
  project: "shop",
  code,
  attempt,
  at,
});
const noAgent: ReleaseAgent = async () => ({ text: ANSWER });

test("c6: the next pass sends saved records before it lists groups; 200 (applied or not) and not_found delete them", async () => {
  const c = config();
  const store = fileRecords(c);
  store.save(rec("g1", 2));
  store.save(rec("g2", 1));
  store.save(rec("g3", 1, Date.now() - 25 * 60 * 60 * 1000));
  const s = fake(c, [], {
    report: async (body) => {
      if ((body as Json).attempt === 2) return { applied: false, state: "done" };
      throw serverError("address.not_found", 404);
    },
  });
  const r = await lane(c, s.client, new Stop(false), noAgent);
  expect(s.sent.map((x) => x.path)).toEqual([
    "/v1/worker/projects/P1/groups/g1/release",
    "/v1/worker/projects/P1/groups/g2/release",
    "/v1/worker/group-release-jobs",
  ]);
  expect(s.reports().map((x) => x.body)).toEqual([
    { attempt: 2, ok: false, interrupted: true, steps: [] },
    { attempt: 1, ok: false, interrupted: true, steps: [] },
  ]);
  expect(saved(c)).toEqual([]);
  expect(r.log).toContain("older than 24 hours and is dropped");
});

test("c6: after a 500, a refusal or a transport failure the record stays, the group is not claimed, and it is sent again", async () => {
  for (const failure of [
    serverError("internal", 500),
    serverError("request.invalid", 400),
    ClientError.transport("connection refused"),
  ]) {
    const c = config();
    fileRecords(c).save(rec("g1", 2));
    let answer: Handler = async () => {
      throw failure;
    };
    const s = fake(c, [JOB], { report: (b) => answer(b) });
    const first = await lane(c, s.client, new Stop(false), noAgent);
    expect(first.log).toContain("sent again on the next pass");
    await lane(c, s.client, new Stop(false), noAgent);
    expect(s.claims()).toHaveLength(0);
    expect(s.reports()).toHaveLength(2);
    expect(saved(c)).toMatchObject([{ code: "g1", attempt: 2 }]);
    // Answered at last: the record goes and the group is claimed in the same pass.
    answer = async () => ({ applied: true, state: "releasing" });
    await lane(c, s.client, new Stop(false), noAgent);
    expect(s.claims().map((x) => x.body)).toEqual([{ attempt: 3 }]);
    expect(saved(c)).toEqual([]);
  }
});
