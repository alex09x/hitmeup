/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A project's federation key (hitmeup-server fed/keys.rs and fed/mod.rs):
// made on first use, rotated with an overlap (both keys valid for
// OVERLAP_MS), the secret never leaves this server. Key ids are
// `<project id>.<ulid>`.

import { randomBytes } from "node:crypto";
import { ulid } from "@hitmeup/proto";
import {
  type FedKey,
  fedKeyCurrent,
  fedKeyInstall,
  fedKeysValid,
} from "@hitmeup/store/src/project/fed-keys.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { publicOf } from "../ed25519.ts";

/** How long a rotated key stays valid (7 days). */
export const OVERLAP_MS = 7 * 86_400_000;

/**
 * Whether `s` is a canonical id (a ULID in its uppercase 26-character form,
 * within 128 bits): project and link ids from peers must be, so they are
 * safe as URL path segments and can't be confused with one another.
 */
export const canonicalId = (s: string) => /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(s);

function fresh(projectId: string): FedKey {
  const seed = new Uint8Array(randomBytes(32));
  return {
    key_id: `${projectId}.${ulid()}`,
    public: publicOf(seed),
    secret: seed,
    created_at: 0,
    retire_at: null,
  };
}

/** The current key (its id and seed), made now if the project has none. */
export function current(db: ProjectDb, now: number): [string, Uint8Array] {
  const k = fedKeyCurrent(db) ?? fedKeyInstall(db, fresh(db.projectId), now, OVERLAP_MS, true);
  return [k.key_id, k.secret];
}

/** Make a new current key; the old one stays valid for OVERLAP_MS. */
export const rotate = (db: ProjectDb, now: number) =>
  fedKeyInstall(db, fresh(db.projectId), now, OVERLAP_MS, false).key_id;

/** Our valid key `keyId` (current, or rotated but in its overlap): its seed, to sign with. */
export const signing = (db: ProjectDb, keyId: string, now: number) =>
  fedKeysValid(db, now).find((k) => k.key_id === keyId)?.secret ?? null;

/** Our keys valid at `now` (what a peer may pin), newest first. */
export const publicKeys = (db: ProjectDb, now: number): [string, Uint8Array][] =>
  fedKeysValid(db, now).map((k) => [k.key_id, k.public]);
