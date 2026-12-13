/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { closeSync, fstatSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { files } from "@hitmeup/client";
import { hasKeyCleanup, keyCleanupEntries } from "./agent-key-cleanup.ts";
import { CleanupDir, checkCleanupDir, isMissing } from "./agent-key-path.ts";
import { tryLock } from "./lock.ts";
import { existingLanes, InstallSlot, installedSlots, statePath } from "./worker-install.ts";
import { laneDir } from "./worker-lanes.ts";
import { stateDir } from "./worker-state.ts";

export function installedLaneStates(config: string, extra: InstallSlot[] = []) {
  const legacy = files.loadJson(stateDir(config), "slot.json");
  const slots = [...extra, ...installedSlots(config)];
  if (legacy !== undefined) slots.push(InstallSlot.parse(legacy));
  const states = new Map<string, string>();
  for (const slot of slots) {
    const base = statePath(config, slot);
    for (const lane of existingLanes(base)) states.set(laneDir(base, lane), slot.grant.project);
  }
  return states;
}

/** Held from before home preparation until the last scan or durable deferral. */
export function lockAgentHome(root: string, agent: string) {
  if (agent === "" || agent === "." || agent === ".." || basename(agent) !== agent)
    throw new Error("invalid agent home name");
  checkCleanupDir(root);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  using parent = CleanupDir.open(root);
  using fences = parent.childOrCreate("agent-key-fences");
  const dir = fences.childOrCreate(agent);
  try {
    parent.sync();
    fences.sync();
    dir.assertCurrent();
    const lock = tryLock(join(dir.path, "lock"));
    if (lock === undefined) {
      dir[Symbol.dispose]();
      return;
    }
    return {
      pending() {
        const names = dir.entries().map((entry) => entry.name);
        if (names.includes("unchecked")) {
          try {
            using home = CleanupDir.open(join(root, "agent-home", agent));
            home.assertCurrent();
            return true;
          } catch (e) {
            if (!isMissing(e)) throw e;
            dir.remove("unchecked");
          }
        }
        if (names.includes("pending")) {
          const fd = dir.openFile("pending");
          try {
            const st = fstatSync(fd);
            if (!st.isFile() || st.nlink !== 1 || st.size > 16384) return true;
            const { state, run } = JSON.parse(readFileSync(fd, "utf8"));
            if (
              typeof state !== "string" ||
              !isAbsolute(state) ||
              typeof run !== "string" ||
              !/^[a-z0-9_-]+$/i.test(run) ||
              hasKeyCleanup(state, run)
            )
              return true;
          } finally {
            closeSync(fd);
          }
        }
        // Notes made before the shared fence was introduced still protect the same home.
        const lanes = [...installedLaneStates(dirname(root)).keys()];
        lanes.push(join(root, "key-chat"));
        return lanes.some((state) =>
          keyCleanupEntries(state).some(
            (entry) => "damaged" in entry || entry.record.agent === agent,
          ),
        );
      },
      mark(state: string, run: string) {
        dir.save("pending", JSON.stringify({ state, run }));
        dir.assertCurrent();
      },
      unchecked() {
        dir.save("unchecked", "The agent home needs cleanup before it can be reused.\n");
        dir.assertCurrent();
      },
      [Symbol.dispose]() {
        lock.close();
        dir[Symbol.dispose]();
      },
    };
  } catch (e) {
    dir[Symbol.dispose]();
    throw e;
  }
}
