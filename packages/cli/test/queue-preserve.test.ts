/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Queue pass stopped by a preserve (Stop.preserve) leaves its recoverable
// claim and its recovery ref, sends no end and cleans nothing; the next pass
// replays the claim and finishes the landing with the landing commit the
// first pass made, never a second merge, and a pass after it lands nothing
// more.

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Stop } from "../src/host-stop.ts";
import {
  actions,
  device,
  fakeQueue,
  logVerb,
  mergesWritten,
  mig,
  pauseAfter,
  paused,
  TICKET,
  until,
} from "./queue-preserve-support.ts";

const recovery = `refs/heads/hmu/queue/${TICKET}/`;

describe("a Queue pass stopped with its claim kept", () => {
  const f = fakeQueue();
  afterAll(() => f.stop());
  const reset = () => {
    f.steps.length = 0;
    f.claims = 0;
    f.keys.length = 0;
    f.onStep = () => {};
  };

  test("leaves its claim and recovery ref, sends no end, and the replay lands it once", async () => {
    reset();
    const q = await device(f);
    const stop = new Stop(false);
    // The merge is prepared and the server heard of it; then the worker is stopped.
    f.onStep = (a) => {
      if (a === "intent") stop.preserve();
    };
    await q.pass(stop);
    expect(q.out.join("")).toContain("stopped: the Queue's claim is kept");
    // c13: the claim stays, to be replayed.
    expect(existsSync(join(q.state, "claim.json"))).toBe(true);
    // c14: the recovery ref of the prepared merge stays.
    const staged = String(f.entry?.head);
    expect(await q.remote(["for-each-ref", "--format=%(refname)", recovery])).toBe(
      `${recovery}${staged}`,
    );
    // c15: no end was sent, the base did not move, and the candidate branch stays.
    expect(actions(f)).toEqual(["intent"]);
    expect(await q.remote(["rev-parse", "refs/heads/main"])).toBe(q.old);
    expect(await q.remote(["rev-parse", "refs/heads/hmu/web-1/r1"])).toBe(q.head);
    // c16: a new pass replays the saved claim (its key; another key gets nothing
    // from this fake) and lands the candidate with that merge.
    f.onStep = () => {};
    await q.pass(new Stop(false));
    expect(f.keys).toHaveLength(2);
    expect(f.keys[1]).toBe(f.keys[0] as string);
    expect(actions(f)).toEqual(["intent", "observed"]);
    expect(await q.remote(["rev-parse", "refs/heads/main"])).toBe(staged);
    expect(await q.remote(["show", "refs/heads/main:index.html"])).toBe("<h1>page</h1>");
    expect(q.out.join("")).toContain("web#1: done");
    // The landing is done: its recovery ref goes.
    expect(await q.remote(["for-each-ref", "--format=%(refname)", recovery])).toBe("");
    // c17: a second pass after the replay lands nothing more.
    const claims = f.claims;
    await q.pass(new Stop(false));
    expect(f.claims).toBe(claims + 1);
    expect(f.keys[2]).not.toBe(f.keys[0] as string);
    expect(actions(f)).toEqual(["intent", "observed"]);
    expect(await q.remote(["rev-parse", "refs/heads/main"])).toBe(staged);
  }, 60_000);

  test("stopped after the base moved and before the end was sent: the replay only reports it", async () => {
    reset();
    const q = await device(f);
    const stop = new Stop(false);
    const take = pauseAfter(q.d, "push", "*:refs/heads/main");
    let first: Promise<void>;
    try {
      first = q.pass(stop);
      await until(() => paused(q.d));
      stop.preserve();
      writeFileSync(join(q.d, "go"), "");
      await first;
    } finally {
      take();
    }
    const staged = String(f.entry?.head);
    // The base update that had begun ended; nothing was reported, the claim stays.
    expect(await q.remote(["rev-parse", "refs/heads/main"])).toBe(staged);
    expect(actions(f)).toEqual(["intent"]);
    expect(existsSync(join(q.state, "claim.json"))).toBe(true);
    // c18: the replay (the same claim key) finishes it without a second merge.
    await q.pass(new Stop(false));
    expect(f.keys[1]).toBe(f.keys[0] as string);
    expect(actions(f)).toEqual(["intent", "observed"]);
    // One landing commit on the base, the one the first pass made.
    expect(await q.remote(["rev-list", `${q.old}..refs/heads/main`])).toBe(staged);
    expect(await q.remote(["rev-parse", `${staged}^1`])).toBe(q.old);
    expect(await q.remote(["for-each-ref", "--format=%(refname)", recovery])).toBe("");
  }, 60_000);

  // Renumbering needs `merge-tree --write-tree` (git 2.38).
  const v = /(\d+)\.(\d+)/.exec(Bun.spawnSync(["git", "--version"]).stdout.toString());
  const modern = v !== null && (Number(v[1]) > 2 || (Number(v[1]) === 2 && Number(v[2]) >= 38));
  const cases = [
    { what: "merge", migrations: false },
    ...(modern ? [{ what: "renumbered landing", migrations: true }] : []),
  ];
  test.each(cases)(
    "stopped after the $what was staged and before the server heard of it: the replay takes it",
    async ({ migrations }) => {
      reset();
      const q = await device(f, { migrations });
      const stop = new Stop(false);
      const firstLog = join(q.d, "first-commit-tree.log");
      const take = pauseAfter(q.d, "update-ref", `${recovery}*`);
      const unlogFirst = logVerb(q.d, "commit-tree", firstLog);
      let first: Promise<void>;
      try {
        first = q.pass(stop);
        await until(() => paused(q.d));
        stop.preserve();
        writeFileSync(join(q.d, "go"), "");
        await first;
      } finally {
        unlogFirst();
        take();
      }
      // The first pass wrote its one landing merge (the log sees it).
      expect(mergesWritten(firstLog)).toHaveLength(1);
      // Nothing was reported; the merge is only in its recovery ref.
      expect(actions(f)).toEqual([]);
      expect(f.entry?.phase).toBe("checking");
      const ref = await q.remote(["for-each-ref", "--format=%(refname)", recovery]);
      const staged = ref.slice(recovery.length);
      expect(staged).toMatch(/^[0-9a-f]{40}$/);
      expect(await q.remote(["rev-parse", "refs/heads/main"])).toBe(q.old);
      // A new merge made now would get another commit time, and so another commit.
      await Bun.sleep(1100);
      // c18: the replay prepares again and lands the merge already staged, not a second one:
      // it writes no merge commit at all (a renumbered landing too), not even a dangling one.
      const log = join(q.d, "commit-tree.log");
      const unlog = logVerb(q.d, "commit-tree", log);
      try {
        await q.pass(new Stop(false));
      } finally {
        unlog();
      }
      expect(mergesWritten(log)).toEqual([]);
      expect(f.keys[1]).toBe(f.keys[0] as string);
      expect(actions(f)).toEqual(["intent", "observed"]);
      expect(f.steps.find((s) => s.action === "intent")?.head).toBe(staged);
      expect(await q.remote(["rev-list", `${q.old}..refs/heads/main`])).toBe(staged);
      expect(await q.remote(["show", "refs/heads/main:index.html"])).toBe("<h1>page</h1>");
      if (migrations) {
        expect(q.out.join("")).toContain("server v002 -> v003");
        expect(await q.remote(["show", `refs/heads/main:${mig(3)}`])).toBe(
          "ALTER TABLE t ADD COLUMN b TEXT;",
        );
      }
      // No second recovery ref was made, and the one there goes with the landing.
      expect(await q.remote(["for-each-ref", "--format=%(refname)", recovery])).toBe("");
    },
    60_000,
  );

  test("a GitHub branch landing stopped as its push ends reports nothing; the replay finishes it", async () => {
    reset();
    const q = await device(f, { landing: "branch" });
    const stop = new Stop(false);
    const take = pauseAfter(q.d, "push", "*:refs/heads/hitmeup/*");
    let first: Promise<void>;
    try {
      first = q.pass(stop);
      await until(() => paused(q.d));
      stop.preserve();
      writeFileSync(join(q.d, "go"), "");
      await first;
    } finally {
      take();
    }
    const staged = String(f.entry?.head);
    // The push that had begun ended; no end was reported and nothing was cleaned.
    expect(await q.remote(["rev-parse", "refs/heads/hitmeup/web-1"])).toBe(staged);
    expect(actions(f)).toEqual(["intent"]);
    expect(existsSync(join(q.state, "claim.json"))).toBe(true);
    expect(existsSync(join(q.state, "observed.json"))).toBe(false);
    expect(await q.remote(["for-each-ref", "--format=%(refname)", recovery])).toBe(
      `${recovery}${staged}`,
    );
    expect(await q.remote(["rev-parse", "refs/heads/main"])).toBe(q.old);
    // The replay (the same claim key) reports the branch once and cleans up.
    await q.pass(new Stop(false));
    expect(f.keys[1]).toBe(f.keys[0] as string);
    expect(actions(f)).toEqual(["intent", "github_branch"]);
    expect(q.out.join("")).toContain("web#1: done");
    expect(await q.remote(["for-each-ref", "--format=%(refname)", recovery])).toBe("");
  }, 60_000);
});
