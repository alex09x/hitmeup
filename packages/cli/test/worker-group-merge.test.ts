/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The group merge lane of the worker against a fake server: a server without
// the merge routes is skipped quietly; one that has them gets one job claimed,
// run and reported; a stopping worker ends the agent at once and reports
// nothing; the lane is one of the worker pass's lanes.

import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type Client, ClientError } from "@hitmeup/client";
import { GroupMergeResult } from "@hitmeup/proto";
import { Stop } from "../src/host-stop.ts";
import { groupLane } from "../src/worker-group-lane.ts";
import { runGroupMerges, serveGroupMerges } from "../src/worker-group-merge.ts";
import { BRANCH, CATALOG, install, never, OWNER, program, stand } from "./group-merge-support.ts";

setDefaultTimeout(60_000);

type Call = { method: string; path: string; body?: unknown };

/** A client that notes every call and answers with `answer`. */
function server(calls: Call[], answer: (c: Call) => unknown): Client {
  return {
    call: async (method: string, path: string, o?: { body?: unknown }) => {
      const c = { method, path, ...(o?.body !== undefined ? { body: o.body } : {}) };
      calls.push(c);
      return answer(c);
    },
  } as unknown as Client;
}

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

const lane = (configDir: string, argv: string[], stopped = () => false, cancel = never) => ({
  configDir,
  choose: async () => ({ argv, acp: false }),
  identity: async () => OWNER,
  cancel,
  stopped,
});

test("a server without the merge routes is skipped quietly", async () => {
  const s = stand();
  const calls: Call[] = [];
  const said: string[] = [];
  const c = server(calls, () => {
    throw notFound();
  });
  const n = await serveGroupMerges(c, {
    ...lane(s.configDir, [program(s, "exit 9")]),
    say: (l) => said.push(l),
  });
  expect(n).toBe(0);
  expect(calls.map((x) => [x.method, x.path])).toEqual([["GET", "/v1/worker/group-merge-jobs"]]);
  expect(said).toEqual([]);
});

test("a server whose router answers a bare 404 for the merge routes is skipped quietly", async () => {
  const s = stand();
  const calls: Call[] = [];
  const said: string[] = [];
  const c = server(calls, () => {
    throw ClientError.protocol("HTTP 404 Not Found without an error body");
  });
  const n = await serveGroupMerges(c, {
    ...lane(s.configDir, [program(s, "exit 9")]),
    say: (l) => said.push(l),
  });
  expect(n).toBe(0);
  expect(calls.map((x) => [x.method, x.path])).toEqual([["GET", "/v1/worker/group-merge-jobs"]]);
  expect(said).toEqual([]);
});

test("a server with the merge routes: one job is claimed, run and reported", async () => {
  const s = stand();
  const calls: Call[] = [];
  const route = `/v1/worker/projects/shop/groups/G1/merge`;
  const c = server(calls, (x) => {
    if (x.path === "/v1/worker/group-merge-jobs") return { items: [s.job] };
    if (x.path === `${route}/claim`) return s.claim;
    if (x.path === `${route}/result`) return { applied: true };
    throw notFound();
  });
  const head = s.o("rev-parse", BRANCH);
  const base = s.o("rev-parse", "main");
  const n = await serveGroupMerges(
    c,
    lane(s.configDir, [program(s, "printf 'group\\nbase\\n' > shared.txt")]),
  );
  expect(n).toBe(1);
  expect(calls.map((x) => [x.method, x.path])).toEqual([
    ["GET", "/v1/worker/group-merge-jobs"],
    ["POST", `${route}/claim`],
    ["POST", `${route}/result`],
  ]);
  expect(calls[1]?.body).toEqual({ attempt: 1 });
  const r = GroupMergeResult.parse(calls[2]?.body);
  if (r.status !== "ok") throw new Error(`failed: ${r.reason}`);
  expect([r.claim, r.fence]).toEqual([s.claim.claim, s.claim.fence]);
  expect([r.old_head, r.base_sha]).toEqual([head, base]);
  expect(s.s("rev-list", "--parents", "-n", "1", r.head_sha).split(" ")).toEqual([
    r.head_sha,
    head,
    base,
  ]);
  expect(s.s("rev-parse", r.ref)).toBe(r.head_sha);
  // Nothing was pushed.
  expect([s.o("rev-parse", BRANCH), s.o("rev-parse", "main")]).toEqual([head, base]);
});

test("a stopping worker ends the merge agent at once and reports nothing", async () => {
  const s = stand();
  using w = new Stop(false);
  const calls: Call[] = [];
  const route = `/v1/worker/projects/shop/groups/G1/merge`;
  const c = server(calls, (x) => {
    if (x.path === "/v1/worker/group-merge-jobs") return { items: [s.job] };
    if (x.path === `${route}/claim`) return s.claim;
    return { applied: true };
  });
  const pid = join(s.dir, "agent.pid");
  const agent = program(s, `echo $$ > '${pid}'; exec sleep 30`);
  const l = groupLane(w);
  const served = serveGroupMerges(c, lane(s.configDir, [agent], l.stopped, l.cancel));
  for (let i = 0; i < 200 && !existsSync(pid); i++) await Bun.sleep(50);
  const started = Number(readFileSync(pid, "utf8").trim());
  const t0 = performance.now();
  w.trigger();
  expect(await l.until(served)).toBeUndefined();
  expect(await served).toBe(0);
  l.end();
  expect(performance.now() - t0).toBeLessThan(10_000);
  const alive = () => {
    try {
      process.kill(started, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 100 && alive(); i++) await Bun.sleep(50);
  expect(alive()).toBe(false);
  expect(calls.some((x) => x.path.endsWith("/result"))).toBe(false);
});

test("the lane of the worker pass returns at once when the worker drains", async () => {
  using w = new Stop(false);
  const calls: Call[] = [];
  const c = {
    call: (method: string, path: string) => {
      calls.push({ method, path });
      return new Promise<never>(() => {});
    },
  } as unknown as Client;
  const merges = runGroupMerges(
    c,
    "/nonexistent",
    () => undefined,
    w,
    () => {},
  );
  for (let i = 0; i < 100 && calls.length === 0; i++) await Bun.sleep(10);
  w.drain();
  const got = await Promise.race([merges, Bun.sleep(3000).then(() => "hung")]);
  expect(got).toBe(0);
  expect(calls).toEqual([{ method: "GET", path: "/v1/worker/group-merge-jobs" }]);
  // The worker pass spawns the lane beside the group review and release lanes.
  const pass = readFileSync(join(import.meta.dir, "../src/worker-schedule.ts"), "utf8");
  expect(pass).toContain('lanes.spawn("group-merges\\0"');
  expect(pass).toContain("runGroupMerges(c, config, env.var, stop");
});

test("a catalog slot policy without `command`: the job is claimed, run with the chosen agent and reported", async () => {
  const s = stand();
  rmSync(join(s.configDir, "runner"), { recursive: true });
  install(s, "S1", CATALOG);
  const calls: Call[] = [];
  const route = "/v1/worker/projects/shop/groups/G1/merge";
  const c = server(calls, (x) => {
    if (x.path === "/v1/worker/group-merge-jobs") return { items: [s.job] };
    if (x.path === `${route}/claim`) return s.claim;
    return { applied: true };
  });
  const n = await serveGroupMerges(
    c,
    lane(s.configDir, [program(s, "printf 'group\\nbase\\n' > shared.txt")]),
  );
  expect(n).toBe(1);
  expect(calls.some((x) => x.path.endsWith("/refused"))).toBe(false);
  expect(GroupMergeResult.parse(calls.at(-1)?.body).status).toBe("ok");
});
