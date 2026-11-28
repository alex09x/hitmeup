/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The outbox's order key of a chat address
// (crates/hitmeup-desktop-core/src/outbox_route.rs): equal for the
// spellings of one server chat that this side can tell apart offline, so a
// later message never overtakes an earlier one to the same chat.
//
// - Case and spaces never matter.
// - `#all`, `#*`, `all` and `*` are the built-in group.
// - A DM list (`dm:@bob,@carol`) is its participants without the sender,
//   sorted and each once: `dm:@carol,@bob` and `dm:@me,@bob,@carol` are the
//   same DM.
// - A group's name and its id are told apart only by the server: a client
//   sends one chat always with the same address (the chat list's `ref`).

const ALL = new Set(["#all", "#*", "all", "*"]);

/** Rust's `trim_start_matches('@')`. */
const noAts = (s: string) => s.replace(/^@+/, "");

/** The order key of chat address `spec` sent by `me` (a username). */
export function route(spec: string, me: string): string {
  const s = spec.trim().toLowerCase();
  const self = me.trim().toLowerCase();
  if (s.startsWith("dm:")) {
    const list = s.slice(3);
    if (list.startsWith("@") || list.includes(",")) {
      const names = list
        .split(",")
        .map((n) => noAts(n.trim()))
        .filter((n) => n !== "" && n !== self);
      // Sorted by code units, as Rust sorts strings by bytes for ASCII names.
      const unique = [...new Set(names)].sort((a, b) => Number(a > b) - Number(a < b));
      return `dm:@${unique.join(",@")}`;
    }
  }
  return ALL.has(s) ? "#all" : s;
}
