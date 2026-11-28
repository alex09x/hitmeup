/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Outboxes still to take over (crates/hitmeup-desktop-core/src/takeover.rs),
// kept in `<dir>/takeover.json` (0600). When the server stops taking a
// device's sign-in, that device is noted for its account (server and
// username) BEFORE anything else happens, so a crash anywhere later leaves
// the note; the next device of the same account takes over every noted
// device's outbox, oldest first, and only then sends anything. A device
// signed out again before its own takeover finished is noted after the one
// it was waiting for: the whole chain moves on. Another account's notes are
// left alone.

import { join } from "node:path";
import { files } from "@hitmeup/client";
import { z } from "zod";
import { lockWait } from "./outbox-lock.ts";

const FILE = "takeover.json";
const LOCK = "takeover.lock";

const Pending = z.object({
  server: z.string(),
  username: z.string(),
  /** Oldest first. */
  devices: z.array(z.string()),
});
const Record = z.object({ pending: z.array(Pending) });
type Record = z.infer<typeof Record>;

function load(dir: string): Record {
  const v = files.loadJson(dir, FILE);
  if (v === undefined) return { pending: [] };
  const r = Record.safeParse(v);
  if (!r.success) throw new Error(`${join(dir, FILE)} is damaged: ${r.error.message}`);
  return r.data;
}

/**
 * `f` on the record, saved, as ONE change: an exclusive OS lock on
 * `<dir>/takeover.lock` (its path never removed) is held from the read to
 * the save, so no caller (another app) loses another's change. Reading
 * alone needs no lock: a save replaces the file whole.
 */
function change(dir: string, f: (r: Record) => void): void {
  files.createDir(dir);
  const lock = lockWait(join(dir, LOCK));
  try {
    const r = load(dir);
    f(r);
    files.save(dir, FILE, JSON.stringify(r, null, 2));
  } finally {
    lock.release();
  }
}

const mine = (server: string, username: string) => (p: { server: string; username: string }) =>
  p.server === server && p.username === username;

/** Device `device` of `username` on `server` was signed out: its outbox is to be taken over by the next sign-in of the same account. */
export function handOver(dir: string, server: string, username: string, device: string): void {
  change(dir, (r) => {
    let p = r.pending.find(mine(server, username));
    if (p === undefined) {
      p = { server, username, devices: [] };
      r.pending.push(p);
    }
    if (!p.devices.includes(device)) p.devices.push(device);
  });
}

/**
 * The earlier devices whose outboxes `device` of `username` on `server` is
 * to take over, oldest first (never `device` itself). An error when the
 * record cannot be read: the caller then cannot know whether older messages
 * wait, and sends nothing.
 */
export function pending(dir: string, server: string, username: string, device: string): string[] {
  const p = load(dir).pending.find(mine(server, username));
  return (p?.devices ?? []).filter((d) => d !== device);
}

/** `old` is taken over (or given up by the person): forget it. */
export function done(dir: string, server: string, username: string, old: string): void {
  change(dir, (r) => {
    for (const p of r.pending.filter(mine(server, username))) {
      p.devices = p.devices.filter((d) => d !== old);
    }
    r.pending = r.pending.filter((p) => p.devices.length > 0);
  });
}
