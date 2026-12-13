/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, statfsSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { lock, tryLock } from "./lock.ts";
import {
  entryId,
  FOLDER,
  listSalvaged,
  noteFor,
  readEntry,
  type Salvaged,
  type SalvageInput,
  salvageLock,
  saveNote,
} from "./salvage.ts";
import { copyScanned, scanCopy, syncDirectory } from "./salvage-copy.ts";
import { removeTree } from "./worker-lanes-util.ts";

export interface Capacity {
  maxBytes: number;
  ageMs: number;
  floor: number;
  free: () => number;
}

const unlimited: Capacity = {
  maxBytes: Infinity,
  ageMs: Infinity,
  floor: 0,
  free: () => Infinity,
};

export function volumeFree(root: string, dev: number, stand?: string): number {
  const info = lstatSync(root);
  if (!info.isDirectory() || info.dev !== dev) throw new Error("the salvage volume disappeared");
  const s = statfsSync(root);
  const free = stand === undefined ? s.bavail * s.bsize : Number(stand);
  if (!Number.isFinite(free)) throw new Error("cannot determine free space on the salvage volume");
  return free;
}

const copyLockPath = (root: string) => join(root, ".copy.lock");
export const trySalvageCopyLock = (root: string) => tryLock(copyLockPath(root));

// Requires both locks. Staging directories left by a dead copier have no owner.
export function pruneSalvage(root: string, capacity: Capacity, now: number, incoming = 0): void {
  const free = () => capacity.free() - incoming >= capacity.floor;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory() && /^\.copy-[\da-f-]{36}$/.test(entry.name))
      removeTree(join(root, entry.name));
  }
  const all = listSalvaged(root)
    .flatMap((s) =>
      s.note?.bytes === undefined ? [] : [{ dir: s.dir, note: s.note, bytes: s.note.bytes }],
    )
    .sort((a, b) => a.note.at.localeCompare(b.note.at));
  let total = all.reduce((sum, entry) => sum + entry.bytes, incoming);
  for (const { dir, note, bytes } of all) {
    if (note.active || note.source_pending) continue;
    if (now - Date.parse(note.at) >= capacity.ageMs || total > capacity.maxBytes || !free()) {
      removeTree(dir);
      total -= bytes;
    }
  }
  if (incoming > 0 && (total > capacity.maxBytes || !free()))
    throw new Error(
      "salvage cannot fit within its size limit and the destination free-space floor",
    );
  if (incoming === 0 && !free())
    throw new Error("the salvage volume is below its free-space floor");
}

/** Serialize copies on the volume, while letting carry-overs use the root between prune and publish. */
export async function copySalvage(
  root: string,
  folder: string,
  input: SalvageInput,
  id: string,
  capacity: Capacity = unlimited,
  // Kept until the caller durably records publication and can dispose of the source.
  pending = false,
): Promise<Salvaged> {
  const within = (a: string, b: string) => {
    const rel = relative(a, b);
    return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith("../"));
  };
  if (
    within(realpathSync(folder), realpathSync(root)) ||
    within(realpathSync(root), realpathSync(folder))
  )
    throw new Error("the Run and salvage directories overlap");
  using _copy = await lock(copyLockPath(root));
  const dir = join(root, id);
  const prior = readEntry(dir);
  if (prior.note !== undefined) return prior;
  const scan = await scanCopy(folder);
  if (scan.bytes > capacity.maxBytes) throw new Error("the Run exceeds the salvage size limit");
  {
    using _guard = salvageLock(root);
    pruneSalvage(root, capacity, (input.at ?? new Date()).getTime(), scan.bytes);
  }
  const stage = join(root, `.copy-${id}`);
  mkdirSync(stage, { mode: 0o700 });
  try {
    await copyScanned(folder, join(stage, FOLDER), scan, (bytes) => {
      if (capacity.free() - bytes < capacity.floor)
        throw new Error("copy would cross the destination free-space floor");
    });
    if (capacity.free() < capacity.floor)
      throw new Error("the destination is below its free-space floor");
    const note = { ...noteFor(input), bytes: scan.bytes, source_pending: pending };
    saveNote(stage, note);
    syncDirectory(stage);
    using _guard = salvageLock(root);
    renameSync(stage, dir);
    syncDirectory(root);
    return { dir, note };
  } finally {
    removeTree(stage);
  }
}

/** Save a folder to an explicitly supplied root. Worker transfers use the configured destination. */
export async function salvage(
  root: string,
  folder: string,
  input: SalvageInput,
): Promise<Salvaged> {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const entry = await copySalvage(root, folder, input, entryId());
  removeTree(folder);
  return entry;
}
