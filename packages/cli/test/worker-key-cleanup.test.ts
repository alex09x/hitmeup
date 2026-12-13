/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { identifyKey, keyCleanupEntries, saveKeyCleanup } from "../src/agent-key-cleanup.ts";
import { workerStateRoot } from "../src/agent-key-route.ts";
import { Stop } from "../src/host-stop.ts";
import { loadLimits } from "../src/route-config.ts";
import { quarantineFiles } from "../src/runner-key-recover.ts";
import * as kept from "../src/runner-state.ts";
import { installedSlots, roleState } from "../src/worker-install.ts";
import { deferKeyCleanup, KeyCleanupRetries } from "../src/worker-key-retry.ts";
import { laneDir } from "../src/worker-lanes.ts";
import { runWorker } from "../src/worker-schedule.ts";
import { sweepEnd } from "../src/worker-sweep-wire.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";
import { until } from "./runner-plan-recover-support.ts";
import { setup, team } from "./worker-team-support.ts";

test("a restarted idle scheduler retries quarantine deletion with no kept Run", async () => {
  const h = await Harness.start();
  const origin = await setup(h);
  await team(h, "shop", origin, true);
  await ok(h, ["worker", "run", "--once"]);
  const slot = installedSlots(h.configDir()).find((s) => s.role.role === "build");
  if (slot === undefined) throw new Error("the build slot was not installed");
  const state = laneDir(roleState(h.configDir(), slot), 2);
  const id = "quarantined";
  const sweep = sweepEnd(h.configDir(), [slot], () => {});
  expect(sweep.quarantined?.(id)).toBe(false);
  const { worktrees } = loadLimits(h.configDir(), h.env().var);
  const folder =
    worktrees === undefined
      ? join(state, "work", id)
      : join(worktrees, slot.grant.project, slot.grant.repo.name, "runs", id);
  const locked = join(folder, "agent");
  mkdirSync(join(locked, "agent"), { recursive: true });
  const home = join(workerStateRoot(h.configDir()), "agent-home", "fake-keyed");
  mkdirSync(home, { recursive: true });
  const file = join(locked, "report.md");
  const key = "sk-test-quarantined-value";
  writeFileSync(file, key);
  mkdirSync(state, { recursive: true });

  saveKeyCleanup(state, {
    run: id,
    agent: "fake-keyed",
    home,
    repo: slot.grant.repo.name,
    folder,
    folders: [locked, join(locked, "agent")],
    service: "hitmeup-test-key",
    ...identifyKey(key),
    process: null,
    discard: true,
  });
  expect(sweep.quarantined?.(id)).toBe(true);
  let deletable = false;
  const remove = quarantineFiles.remove;
  const deletion = spyOn(quarantineFiles, "remove").mockImplementation(async (path) => {
    if (path === folder && !deletable) throw new Error("test deletion failure");
    await remove(path);
  });
  const fetch0 = globalThis.fetch;
  let claims = 0;
  globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "POST" && /\/runs\/claim(?:\?|$)/.test(new Request(url).url)) claims++;
    return fetch0(url, init);
  }) as typeof fetch;
  try {
    expect(kept.all(state)).toEqual([]);
    await ok(h, ["worker", "run", "--once"]);
    expect(existsSync(file)).toBe(true);
    expect(keyCleanupEntries(state)).toHaveLength(1);
    const pending = "its quarantined folder still needs to be removed";
    const before = h.out.text.length;
    const pendingLines = () =>
      h.out.text
        .slice(before)
        .split("\n")
        .filter((line) => line.includes(pending));
    using stop = new Stop(false);
    const env = { ...h.env(), sleep: (ms: number) => Bun.sleep(Math.min(ms, 200)) };
    const restarted = runWorker(env, false, false, stop);
    try {
      await until(() => pendingLines().length > 0, 10000).catch((e) => {
        throw new Error(`no quarantine deletion retry: ${h.out.text.slice(before)}`, { cause: e });
      });
      deletable = true;
      // The scheduler runs repeatedly, but the unfinished lane waits before re-entering recovery.
      await Bun.sleep(700);
      expect(existsSync(file)).toBe(true);
      await until(() => keyCleanupEntries(state).length === 0, 15000);
      expect(pendingLines()).toHaveLength(1);
    } finally {
      stop.trigger();
      await restarted;
    }
    expect(existsSync(folder)).toBe(false);
    expect(keyCleanupEntries(state)).toEqual([]);
    expect(kept.all(state)).toEqual([]);
    expect(claims).toBe(0);
  } finally {
    globalThis.fetch = fetch0;
    deletion.mockRestore();
  }
}, 60_000);

test("ordinary lane failures propagate on every drive and never schedule cleanup backoff", async () => {
  const retries = new KeyCleanupRetries();
  for (const reason of ["sign-in failed", "sign-in still failed", "sign-in still failed"]) {
    await expect(
      retries.run("queue", async () => {
        throw new Error(reason);
      }),
    ).rejects.toThrow(reason);
    expect(retries.ready("queue")).toBe(true);
  }
  await retries.run("build", async () => {
    expect(deferKeyCleanup("cleanup still pending")).toBe(true);
  });
  expect(retries.ready("build")).toBe(false);
});
