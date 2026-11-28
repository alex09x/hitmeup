/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Projects board's favorites, kept on this device
// (crates/hitmeup-desktop-core/src/projects_board.rs): a JSON list of
// project ids in `favorites.json`, each change under an OS lock. Files and
// locks: the network side's (Bun), never the window's.

import { join } from "node:path";
import { files } from "@hitmeup/client";
import { lockWait } from "./outbox-lock.ts";

/** The favorites file in a device's directory. */
export const FAVORITES = "favorites.json";
const LOCK = "favorites.lock";

/** The favorites kept in `dir` (a JSON list of project ids); none if the file is missing or unreadable. */
export function loadFavorites(dir: string): Set<string> {
  try {
    const v = files.loadJson(dir, FAVORITES);
    return new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

/**
 * Star project `id` (`on`) or not, as ONE change of the file in `dir`: an
 * exclusive OS lock on `favorites.lock` from the read to the save, so
 * windows and apps sharing the file never lose another's stars. The
 * favorites now.
 */
export function star(dir: string, id: string, on: boolean): Set<string> {
  files.createDir(dir);
  const lock = lockWait(join(dir, LOCK));
  try {
    const fav = loadFavorites(dir);
    if (on) fav.add(id);
    else fav.delete(id);
    // Sorted, as Rust's BTreeSet writes it.
    const sorted = [...fav].sort((a, b) => Number(a > b) - Number(a < b));
    files.save(dir, FAVORITES, JSON.stringify(sorted));
    return fav;
  } finally {
    lock.release();
  }
}
