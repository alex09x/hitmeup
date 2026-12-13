/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { createHmac, randomBytes } from "node:crypto";
import { closeSync, fstatSync, readFileSync } from "node:fs";
import { z } from "zod";
import { CleanupDir, isMissing } from "./agent-key-path.ts";

export const KEY_CLEANUP = "key-cleanup";

const identity = z.object({
  pid: z.number().int().gt(1),
  pgid: z.number().int().gt(1),
  start: z.string().min(1),
  boot: z.string().uuid().optional(),
});
const note = z.object({
  run: z.string().regex(/^[a-z0-9_-]+$/i),
  agent: z.string(),
  repo: z.string().optional(),
  home: z.string(),
  folder: z.string(),
  folders: z.array(z.string()).length(2),
  service: z.string(),
  nonce: z.string(),
  proof: z.string(),
  process: identity.nullable(),
  discard: z.boolean(),
});
export type KeyCleanup = z.infer<typeof note>;

const filename = (id: string) => `${id.toLowerCase()}.json`;
type Entry = { record: KeyCleanup } | { damaged: string };

export function syncDir(dir: string): void {
  using pinned = CleanupDir.open(dir);
  pinned.sync();
}

const proofOf = (nonce: string, key: string) =>
  createHmac("sha256", key).update(nonce).digest("hex");

export function identifyKey(key: string) {
  const nonce = randomBytes(32).toString("hex");
  return { nonce, proof: proofOf(nonce, key) };
}

export function matchesKey(record: KeyCleanup, key: string): boolean {
  return record.proof === proofOf(record.nonce, key);
}

export const cleanupJournalFiles = {
  save: (dir: CleanupDir, name: string, data: string) => dir.save(name, data),
};

export function saveKeyCleanup(state: string, record: KeyCleanup): void {
  using parent = CleanupDir.open(state);
  using dir = parent.childOrCreate(KEY_CLEANUP);
  cleanupJournalFiles.save(dir, filename(record.run), JSON.stringify(note.parse(record)));
  parent.sync();
  parent.assertCurrent();
  dir.assertCurrent();
}

export function clearKeyCleanup(state: string, id: string): void {
  using parent = CleanupDir.open(state);
  using dir = parent.child(KEY_CLEANUP);
  try {
    dir.remove(filename(id));
  } catch (e) {
    if (!isMissing(e)) throw e;
    dir.sync();
  }
  parent.assertCurrent();
  dir.assertCurrent();
}

function withNotes<T>(state: string, empty: T, read: (dir: CleanupDir, names: string[]) => T): T {
  let parent: CleanupDir;
  try {
    parent = CleanupDir.open(state);
  } catch (e) {
    if (isMissing(e)) return empty;
    throw e;
  }
  using held = parent;
  let child: CleanupDir;
  try {
    child = held.child(KEY_CLEANUP);
  } catch (e) {
    if (isMissing(e)) return empty;
    throw e;
  }
  using dir = child;
  const names = dir
    .entries()
    .map(({ name }) => name)
    .filter((name) => name.endsWith(".json") && !name.startsWith("."));
  const value = read(dir, names);
  held.assertCurrent();
  dir.assertCurrent();
  return value;
}

export function hasKeyCleanup(state: string, id: string): boolean {
  try {
    return withNotes(state, false, (_, names) => names.includes(filename(id)));
  } catch {
    return true;
  }
}

export function hasKeyCleanups(state: string): boolean {
  try {
    return withNotes(state, false, (_, names) => names.length > 0);
  } catch {
    return true;
  }
}

function readNote(dir: CleanupDir, name: string): Entry {
  try {
    const fd = dir.openFile(name);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size > 16384) return { damaged: name };
      const record = note.parse(JSON.parse(readFileSync(fd, "utf8")));
      return name === filename(record.run) ? { record } : { damaged: name };
    } finally {
      closeSync(fd);
    }
  } catch {
    return { damaged: name };
  }
}

export function keyCleanupEntries(state: string): Entry[] {
  return withNotes<Entry[]>(state, [], (dir, names) =>
    names.sort().map((name) => readNote(dir, name)),
  );
}
