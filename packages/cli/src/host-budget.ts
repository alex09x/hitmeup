/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The hosted runs budget of an agent on this machine
// (crates/hmu/src/host_budget.rs): runs started in the rolling hour, kept in
// `host/<agent_id>.runs`. Checking and reserving is one step under a file
// lock, written atomically, so hosts running at the same time never lose a
// record or pass the limit together.

import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import { files } from "@hitmeup/client";
import { lock } from "./lock.ts";
import { hostDir } from "./worker-scope.ts";

/** One hour, ms. */
export const HOUR_MS = 3_600_000;

function paths(configDir: string, agentId: string): [string, string] {
  const dir = hostDir(configDir, agentId);
  files.createDir(dir);
  return [join(dir, `${agentId}.runs`), join(dir, `${agentId}.runs.lock`)];
}

/**
 * Runs in the last hour. Only a missing file means none: an unreadable or
 * damaged one is an error, so a broken record never frees paid runs.
 */
function read(f: string, now: number): number[] {
  let text: string;
  try {
    text = readFileSync(f, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`cannot read the run budget ${f}: ${(e as Error).message}`);
  }
  const out: number[] = [];
  for (const l of text.split("\n").filter((l) => l.trim() !== "")) {
    if (!/^-?[0-9]+$/.test(l.trim())) {
      throw new Error(
        `the run budget ${f} is damaged (${JSON.stringify(l)}); no hosted runs until it is fixed or removed`,
      );
    }
    const t = Number(l.trim());
    if (now - t < HOUR_MS) out.push(t);
  }
  return out;
}

/** Runs started in the last hour. */
export const used = (configDir: string, agentId: string, now: number) =>
  read(paths(configDir, agentId)[0], now).length;

/** Reserve a run at `now` if fewer than `limit` ran in the last hour: true reserved, false spent. */
export async function reserve(
  configDir: string,
  agentId: string,
  now: number,
  limit: number,
): Promise<boolean> {
  const [f, lockPath] = paths(configDir, agentId);
  using _ = await lock(lockPath);
  const all = read(f, now);
  if (all.length >= limit) return false;
  all.push(now);
  // On disk before the run starts: a crash never forgets a paid run.
  const tmp = `${f.slice(0, -5)}.runs.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, all.map((t) => `${t}\n`).join(""));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, f);
  return true;
}
