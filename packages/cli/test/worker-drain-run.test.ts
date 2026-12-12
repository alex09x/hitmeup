/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The worker under a drain, with real Runs and an ACP agent, which lives in
// the worker's pipes and cannot be adopted: the build in flight is preserved
// (its agent stopped, a resume record in its folder, no end sent), the worker
// exits within seconds without waiting for it, and a second worker resumes the
// Run in the same folder and delivers its result.

import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RESUME_FILE } from "../src/saved-work.ts";
import { Harness } from "./harness.ts";
import { alive } from "./runner-preserve-support.ts";
import { agent } from "./runner-support.ts";
import {
  accept,
  drafted,
  drainedId,
  filesNamed,
  keptRuns,
  linesOf,
  requestDrain,
  runsOf,
  until,
  worker,
} from "./worker-drain-support.ts";
import { setup, show, team } from "./worker-team-support.ts";

setDefaultTimeout(240_000);

test("drain with an ACP build in flight: preserved, the worker exits at once, and a second worker resumes it in its folder and delivers", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, true);
  const first = await drafted(h, "one");
  const log = join(h.dir, "builds.log");
  const go = join(h.dir, "go");
  // The build notes each start and its folder, then works for up to 60 seconds, until `go`.
  agent(
    h.dir,
    "build",
    [
      `echo start >> '${log}'`,
      `pwd >> '${h.dir}/folders.log'`,
      `echo $$ > '${h.dir}/build.pid'`,
      "i=0",
      `while [ ! -f '${go}' ] && [ $i -lt 1200 ]; do sleep 0.05; i=$((i+1)); done`,
      "printf 'worker acceptance\\n' > delivered.txt",
    ].join("\n"),
  );
  await accept(h, "one", first);
  const w1 = worker(h);
  try {
    await until("the build to start", () => linesOf(log).length === 1);
    await until("its pid", () => linesOf(join(h.dir, "build.pid")).length === 1);
    const pid = Number(linesOf(join(h.dir, "build.pid"))[0]);
    const asked = requestDrain(h);
    await Promise.race([w1.done, Bun.sleep(10_000)]);
    // c7: the worker exits within 10 seconds of the request; the agent is not waited for.
    expect(w1.ended()).toBe(true);
    expect(Date.now() - asked).toBeLessThan(10_000);
    const id = drainedId(w1.said(), "preserved", "build");
    expect(w1.said()).toContain(`preserved: ${id} (build shop/builder)\n`);
    // c6: the ACP Run is preserved: its agent was stopped, a resume record is in its folder,
    // its kept record stays with no end, and the Ticket has no result yet.
    await until("the agent's end", () => !alive(pid), 10_000);
    const records = filesNamed(h, RESUME_FILE);
    expect(records).toHaveLength(1);
    const folder = dirname(records[0] as string);
    expect(
      (JSON.parse(readFileSync(records[0] as string, "utf8")) as { run_id: string }).run_id,
    ).toBe(id);
    expect(keptRuns(h).get(id)?.end).toBeNull();
    const before = runsOf(await show(h, "shop", "ticket", "one#1")).find((r) => r.id === id);
    expect(before?.head_sha ?? null).toBeNull();
    expect(linesOf(log)).toEqual(["start"]);

    // c8: a second worker resumes the Run in the same folder and delivers its result.
    writeFileSync(go, "");
    const w2 = worker(h);
    try {
      await until("the resume", () =>
        w2.said().includes("preserved earlier; it continues in its folder"),
      );
      let build: Record<string, unknown> | undefined;
      await until(
        "the delivery",
        // Each poll is awaited: no request is in flight when the harness goes.
        async () => {
          build = runsOf(await show(h, "shop", "ticket", "one#1")).find((r) => r.id === id);
          return typeof build?.head_sha === "string";
        },
        120_000,
      );
      // The agent started again in the Run's own folder, the one the preserve kept.
      expect(linesOf(log)).toEqual(["start", "start"]);
      const [was = "", again = ""] = linesOf(join(h.dir, "folders.log"));
      expect(again).toBe(was);
      expect(again.startsWith(folder)).toBe(true);
    } finally {
      w2.stop.trigger();
      await w2.done.catch(() => {});
    }
  } finally {
    writeFileSync(go, "");
    w1.stop.trigger();
    await w1.done.catch(() => {});
  }
});
