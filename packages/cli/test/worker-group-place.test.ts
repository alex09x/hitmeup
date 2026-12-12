/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The place of the group merge lane: the installed build slots of the project
// come first, the old runner/<project>/*.json files second; when no place fits,
// the identity is missing or the chooser refuses, the reason is reported on each
// check until the job is claimed.

import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Client, ClientError } from "@hitmeup/client";
import { GroupMergeRefused, GroupMergeResult } from "@hitmeup/proto";
import { configsOf } from "../src/repo-places.ts";
import { RefusedError } from "../src/route.ts";
import type { MergeOutcome, MergeRunInput } from "../src/runner-group-merge.ts";
import { reportNotTaken, serveGroupMerges } from "../src/worker-group-merge.ts";
import { mergePlace } from "../src/worker-group-place.ts";
import { policyPath } from "../src/worker-install.ts";
import { CATALOG, install, never, OWNER, program, stand } from "./group-merge-support.ts";

setDefaultTimeout(60_000);

type Call = { method: string; path: string; body?: unknown };
const route = "/v1/worker/projects/shop/groups/G1/merge";

/** A client that notes every call; `answer` gives the reply or throws. */
function server(calls: Call[], answer: (c: Call) => unknown): Client {
  return {
    call: async (method: string, path: string, o?: { body?: unknown }) => {
      const c = { method, path, ...(o?.body !== undefined ? { body: o.body } : {}) };
      calls.push(c);
      return answer(c);
    },
  } as unknown as Client;
}

const noRoute = () => ClientError.protocol("HTTP 404 Not Found without an error body");

const dropOldFile = (s: ReturnType<typeof stand>) =>
  rmSync(join(s.configDir, "runner"), { recursive: true });

/** The inputs of the Runs a lane starts, and a stub that ends them as failed. */
function runs() {
  const seen: MergeRunInput[] = [];
  const run = async (i: MergeRunInput): Promise<MergeOutcome> => {
    seen.push(i);
    return { status: "failed", reason: "stub" };
  };
  return { seen, run };
}

const lane = (s: ReturnType<typeof stand>, over: Record<string, unknown> = {}) => ({
  configDir: s.configDir,
  choose: async () => ({ argv: ["x"], acp: false }),
  identity: async () => OWNER,
  cancel: never,
  stopped: () => false,
  ...over,
});

const jobs = (s: ReturnType<typeof stand>, calls: Call[], extra?: (c: Call) => unknown) =>
  server(calls, (x) => {
    if (x.path === "/v1/worker/group-merge-jobs") return { items: [s.job] };
    if (x.path === `${route}/claim`) return s.claim;
    return extra?.(x) ?? { applied: true };
  });

const refusedBodies = (calls: Call[]) =>
  calls.filter((c) => c.path === `${route}/refused`).map((c) => GroupMergeRefused.parse(c.body));

test("a project with only an installed build slot: the merge is claimed, run with the slot's policy and reported", async () => {
  const s = stand();
  dropOldFile(s);
  install(s, "S1");
  const calls: Call[] = [];
  const n = await serveGroupMerges(
    jobs(s, calls),
    lane(s, {
      choose: async () => ({
        argv: [program(s, "printf 'group\\nbase\\n' > shared.txt")],
        acp: false,
      }),
    }),
  );
  expect(n).toBe(1);
  expect(calls.map((c) => c.path)).toEqual([
    "/v1/worker/group-merge-jobs",
    `${route}/claim`,
    `${route}/result`,
  ]);
  expect(GroupMergeResult.parse(calls[2]?.body).status).toBe("ok");
});

test("the slot's policy, state folder and address are the Run's", async () => {
  const s = stand();
  dropOldFile(s);
  install(s, "S1");
  const r = runs();
  await serveGroupMerges(jobs(s, []), lane(s, { run: r.run }));
  expect(r.seen.map((i) => [i.cfg.agent_id, i.state, i.addr])).toEqual([
    ["S1", join(s.dir, "slot-state"), "shop/builder"],
  ]);
});

test("old role files still work, and the slot is preferred when both exist", async () => {
  const s = stand();
  const old = runs();
  await serveGroupMerges(jobs(s, []), lane(s, { run: old.run }));
  expect(old.seen.map((i) => i.cfg.agent_id)).toEqual(["A"]);
  install(s, "S1");
  const both = runs();
  await serveGroupMerges(jobs(s, []), lane(s, { run: both.run }));
  expect(both.seen.map((i) => i.cfg.agent_id)).toEqual(["S1"]);
});

test("a slot that does not allow the job leaves the place to the old file", async () => {
  const s = stand();
  install(s, "S1", { repos: {} });
  const r = runs();
  await serveGroupMerges(jobs(s, []), lane(s, { run: r.run }));
  expect(r.seen.map((i) => i.cfg.agent_id)).toEqual(["A"]);
});

test("no place: nothing is claimed, the reason is sent on each check, a 404 is quiet", async () => {
  const s = stand();
  dropOldFile(s);
  const calls: Call[] = [];
  const said: string[] = [];
  const c = jobs(s, calls);
  for (let i = 0; i < 2; i++)
    expect(await serveGroupMerges(c, lane(s, { say: (l: string) => said.push(l) }))).toBe(0);
  expect(calls.some((x) => x.path.endsWith("/claim"))).toBe(false);
  const sent = refusedBodies(calls);
  expect(sent.map((b) => b.attempt)).toEqual([1, 1]);
  expect(sent[0]?.reason).toContain("no role file of the project");
  expect(said).toHaveLength(2);
  // A server without the route: ignored without an error or a line.
  const quiet: string[] = [];
  const old = server([], (x) => {
    if (x.path === "/v1/worker/group-merge-jobs") return { items: [s.job] };
    throw noRoute();
  });
  expect(await serveGroupMerges(old, lane(s, { say: (l: string) => quiet.push(l) }))).toBe(0);
  expect(quiet).toHaveLength(1);
  await reportNotTaken(old, s.job, "why");
});

test("a failed report never stops the other jobs and is said", async () => {
  const s = stand();
  dropOldFile(s);
  const said: string[] = [];
  const c = server([], (x) => {
    if (x.path === "/v1/worker/group-merge-jobs")
      return { items: [s.job, { ...s.job, group: "G2" }] };
    throw new Error("boom");
  });
  expect(await serveGroupMerges(c, lane(s, { say: (l: string) => said.push(l) }))).toBe(0);
  expect(said.filter((l) => l.includes("was not reported: boom"))).toHaveLength(2);
});

test("a chooser refusal and a missing git identity are reported with their reason", async () => {
  const s = stand();
  const calls: Call[] = [];
  const c = jobs(s, calls);
  await serveGroupMerges(
    c,
    lane(s, {
      choose: async () => {
        throw new RefusedError({ said: "no agent may run", kept: "no agent may run" });
      },
    }),
  );
  await serveGroupMerges(
    c,
    lane(s, {
      identity: async () => {
        throw new Error("no git identity here");
      },
    }),
  );
  expect(calls.some((x) => x.path.endsWith("/claim"))).toBe(false);
  expect(refusedBodies(calls)).toEqual([
    { attempt: 1, reason: "no agent may run" },
    { attempt: 1, reason: "no git identity here" },
  ]);
});

test("once a place fits again the job is claimed and no more reports are sent", async () => {
  const s = stand();
  dropOldFile(s);
  const calls: Call[] = [];
  const c = jobs(s, calls);
  await serveGroupMerges(c, lane(s));
  expect(refusedBodies(calls)).toHaveLength(1);
  install(s, "S1");
  const r = runs();
  expect(await serveGroupMerges(c, lane(s, { run: r.run }))).toBe(1);
  expect(refusedBodies(calls)).toHaveLength(1);
  expect(r.seen).toHaveLength(1);
  expect(calls.at(-2)?.path).toBe(`${route}/claim`);
});

test("a catalog slot policy without `command` is the merge place, with its state folder and address", () => {
  const s = stand();
  dropOldFile(s);
  install(s, "S1", CATALOG);
  const p = mergePlace(s.configDir, s.job);
  if ("why" in p) throw new Error(p.why);
  expect([p.cfg.agent_id, p.cfg.command, p.state, p.addr]).toEqual([
    "S1",
    [],
    join(s.dir, "slot-state"),
    "shop/builder",
  ]);
});

test("a slot whose policy is missing, not JSON or for another agent is refused", () => {
  const spoils: [string, (f: string) => void][] = [
    ["missing", (f) => rmSync(f)],
    ["not JSON", (f) => writeFileSync(f, "{nope")],
    ["other agent", (f) => writeFileSync(f, JSON.stringify({ agent_id: "X" }))],
  ];
  for (const [name, spoil] of spoils) {
    const s = stand();
    dropOldFile(s);
    const slot = install(s, "S1", CATALOG);
    spoil(policyPath(s.configDir, slot));
    const p = mergePlace(s.configDir, s.job);
    if (!("why" in p)) throw new Error(`${name}: a place was returned`);
    expect(p.why).toContain("cannot be used");
  }
});

test("an old role file without `command` is still read by configsOf and is the place when no slot fits", () => {
  const s = stand();
  const text = readFileSync(join(s.configDir, "runner", "shop", "A.json"), "utf8");
  expect(JSON.parse(text).command).toBeUndefined();
  expect(configsOf(s.configDir, "shop").map((c) => c.agent_id)).toEqual(["A"]);
  const p = mergePlace(s.configDir, s.job);
  if ("why" in p) throw new Error(p.why);
  expect([p.cfg.agent_id, p.addr]).toEqual(["A", "shop/builder"]);
});
