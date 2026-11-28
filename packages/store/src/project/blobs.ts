/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Blob manifests (hitmeup-store project/blobs.rs): the life of every
// attachment's bytes, decided in project.db alone (the bytes live in
// blobs.db, blob-bytes.ts).
//
// 1. Reserve: an `uploading` row with an upload pin and a quota reservation
//    of the declared size, checked against the project's storage (sealed
//    compressed bytes + open reservations).
// 2. The caller streams the bytes into blobs.db under that generation.
// 3. Seal: `ready`, the real sizes, the reservation released, and the
//    uploader granted access to the content. If the same content is already
//    ready, the new generation is dropped and the existing one kept.
// 4. Attaching references a ready generation.
// 5. Collect: an unreferenced, unpinned blob (or an abandoned upload) is
//    first marked `deleting` here, atomically; then its bytes go, then the
//    row. Each step is idempotent.
//
// Knowing a SHA grants nothing: access is an upload of the same bytes, or
// reading a message that has it.

import type { Database } from "bun:sqlite";
import { read, write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";

/** How long a fresh upload stays pinned (to be attached) before it can be collected unreferenced. */
export const UPLOAD_PIN_MS = 24 * 60 * 60 * 1000;

/** The longest a download may take: past it, the server stops sending (the client resumes with Range). */
export const DOWNLOAD_PIN_MS = 60 * 60 * 1000;

/**
 * A download's pin lasts this long: twice the longest transfer, so the
 * collector never removes bytes a running transfer may still read (also
 * bounds a pin whose release was lost).
 */
export const DOWNLOAD_HOLD_MS = 2 * DOWNLOAD_PIN_MS;

/** A manifest row. */
export interface Blob {
  sha256: string;
  generation: number;
  /** `uploading`, `ready` or `deleting`. */
  state: string;
  /** Uncompressed bytes (declared while uploading, real once ready). */
  size: number;
  compressed: number | null;
  mime: string | null;
  created_by: string;
  created_at: number;
}

/** What sealing did: this upload is the stored copy, or the same content was stored already (drop these bytes). */
export type Sealed = { new: Blob } | { existing: Blob };

/** A blob generation, as the collector names it. */
export interface BlobKey {
  sha256: string;
  generation: number;
}

const COLS = "sha256, generation, state, size, compressed, mime, created_by, created_at";

const USED = `SELECT COALESCE(SUM(CASE state WHEN 'ready' THEN COALESCE(compressed, size) ELSE reserved END), 0) AS n
         FROM blobs WHERE state IN ('ready','uploading')`;

/** Storage in use: sealed compressed bytes plus open reservations. */
const usedTx = (c: Database) => c.query<{ n: number }, []>(USED).get()?.n ?? 0;

const oneBlob = (c: Database, sha256: string, generation: number) =>
  c
    .query<Blob, [string, number]>(`SELECT ${COLS} FROM blobs WHERE sha256=?1 AND generation=?2`)
    .get(sha256, generation);

const readyTx = (c: Database, sha256: string) =>
  c
    .query<Blob, [string]>(
      `SELECT ${COLS} FROM blobs WHERE sha256=?1 AND state='ready' ORDER BY generation DESC LIMIT 1`,
    )
    .get(sha256);

/**
 * Reserve an upload of `size` bytes of content `sha256` by `principal`: a
 * new `uploading` generation, pinned for UPLOAD_PIN_MS, holding `reserve`
 * bytes of the project's storage (the worst case once compressed).
 * `storage_full` when the project's storage (`limit` bytes) can't hold it.
 * Generations come from one project counter and are never reused, even after
 * a blob is forgotten: a delayed delete of an old generation can't touch a
 * new upload.
 */
export function reserveBlob(
  db: ProjectDb,
  sha256: string,
  size: number,
  reserve: number,
  mime: string | null,
  principal: string,
  limit: number,
  now: number,
): Blob {
  return write(db, (c) =>
    immediate(c, (tx) => {
      if (usedTx(tx) + reserve > limit) throw new StoreError({ kind: "storage_full", limit });
      tx.run(
        `INSERT OR IGNORE INTO meta(key, value)
                 VALUES ('blob_generation', (SELECT CAST(COALESCE(MAX(generation), 0) AS TEXT) FROM blobs))`,
      );
      tx.run(
        "UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key='blob_generation'",
      );
      const generation =
        tx
          .query<{ g: number }, []>(
            "SELECT CAST(value AS INTEGER) AS g FROM meta WHERE key='blob_generation'",
          )
          .get()?.g ?? 1;
      tx.query(
        `INSERT INTO blobs(sha256, generation, state, size, reserved, mime, created_by, created_at)
                 VALUES (?1,?2,'uploading',?3,?4,?5,?6,?7)`,
      ).run(sha256, generation, size, reserve, mime, principal, now);
      tx.query(
        "INSERT OR REPLACE INTO blob_pins(sha256, generation, reason, until) VALUES (?1,?2,'upload',?3)",
      ).run(sha256, generation, now + UPLOAD_PIN_MS);
      const b = oneBlob(tx, sha256, generation);
      if (b === null) throw new StoreError({ kind: "not_found" });
      return b;
    }),
  );
}

/** Whether upload `generation` is still open (not collected): checked before each chunk is written. */
export function uploadOpen(db: ProjectDb, sha256: string, generation: number): boolean {
  return read(
    db,
    (c) =>
      c
        .query("SELECT 1 FROM blobs WHERE sha256=?1 AND generation=?2 AND state='uploading'")
        .get(sha256, generation) !== null,
  );
}

/**
 * Keep ready `generation` while a download serves it: a pin named `reason`,
 * set only if it is still ready (atomically with that check), so the
 * collector can't mark it meanwhile. False if it isn't ready.
 */
export function pinDownload(
  db: ProjectDb,
  sha256: string,
  generation: number,
  reason: string,
  now: number,
): boolean {
  return write(
    db,
    (c) =>
      c
        .query(
          `INSERT OR REPLACE INTO blob_pins(sha256, generation, reason, until)
                 SELECT sha256, generation, ?3, ?4 FROM blobs WHERE sha256=?1 AND generation=?2 AND state='ready'`,
        )
        .run(sha256, generation, reason, now + DOWNLOAD_HOLD_MS).changes === 1,
  );
}

/** Whether any manifest names the generation: bytes without one are orphans and may go. */
export function blobKnown(db: ProjectDb, sha256: string, generation: number): boolean {
  return read(
    db,
    (c) =>
      c.query("SELECT 1 FROM blobs WHERE sha256=?1 AND generation=?2").get(sha256, generation) !==
      null,
  );
}

/** Release a pin set by pinDownload. */
export function unpinBlob(db: ProjectDb, sha256: string, generation: number, reason: string): void {
  write(db, (c) => {
    c.query("DELETE FROM blob_pins WHERE sha256=?1 AND generation=?2 AND reason=?3").run(
      sha256,
      generation,
      reason,
    );
  });
}

/**
 * Seal an upload: its bytes are stored and verified (`size` real
 * uncompressed, `compressed` stored). The uploader gets access to the
 * content. `not_found` if the upload isn't open; if the stored bytes outgrew
 * the reservation, the extra must fit the project's storage (`limit`), else
 * `storage_full`.
 */
export function sealBlob(
  db: ProjectDb,
  sha256: string,
  generation: number,
  size: number,
  compressed: number,
  limit: number,
  now: number,
): Sealed {
  return write(db, (c) =>
    immediate(c, (tx): Sealed => {
      const up = tx
        .query<{ created_by: string; reserved: number }, [string, number]>(
          "SELECT created_by, reserved FROM blobs WHERE sha256=?1 AND generation=?2 AND state='uploading'",
        )
        .get(sha256, generation);
      if (up === null) throw new StoreError({ kind: "not_found" });
      if (compressed > up.reserved && usedTx(tx) - up.reserved + compressed > limit) {
        throw new StoreError({ kind: "storage_full", limit });
      }
      tx.query(
        "INSERT OR IGNORE INTO blob_access(sha256, principal_id, granted_at) VALUES (?1,?2,?3)",
      ).run(sha256, up.created_by, now);
      const existing = readyTx(tx, sha256);
      if (existing !== null) {
        // Stored once: drop this copy, keep the existing one pinned for this
        // uploader's send.
        tx.query(
          "UPDATE blobs SET state='deleting', reserved=0 WHERE sha256=?1 AND generation=?2",
        ).run(sha256, generation);
        tx.query(
          "INSERT OR REPLACE INTO blob_pins(sha256, generation, reason, until) VALUES (?1,?2,'upload',?3)",
        ).run(sha256, existing.generation, now + UPLOAD_PIN_MS);
        return { existing };
      }
      tx.query(
        `UPDATE blobs SET state='ready', size=?3, compressed=?4, reserved=0, ready_at=?5
                 WHERE sha256=?1 AND generation=?2`,
      ).run(sha256, generation, size, compressed, now);
      const sealed = oneBlob(tx, sha256, generation);
      if (sealed === null) throw new StoreError({ kind: "not_found" });
      return { new: sealed };
    }),
  );
}

/** Give up an open upload (its bytes are collected). */
export function abortBlob(db: ProjectDb, sha256: string, generation: number): void {
  write(db, (c) => {
    c.query(
      `UPDATE blobs SET state='deleting', reserved=0
                 WHERE sha256=?1 AND generation=?2 AND state='uploading'`,
    ).run(sha256, generation);
  });
}

/** The ready copy of content `sha256`, if any. */
export function readyBlob(db: ProjectDb, sha256: string): Blob | null {
  return read(db, (c) => readyTx(c, sha256));
}

/** Whether `principal` uploaded content `sha256` (own access). */
export function uploadedBlob(db: ProjectDb, sha256: string, principal: string): boolean {
  return read(
    db,
    (c) =>
      c
        .query("SELECT 1 FROM blob_access WHERE sha256=?1 AND principal_id=?2")
        .get(sha256, principal) !== null,
  );
}

/**
 * Mark for deletion, atomically, up to `limit` blobs nothing needs any more:
 * ready with no live attachment and no live pin, or uploads abandoned past
 * their pin. Returns every `deleting` blob (including earlier ones), for the
 * caller to delete the bytes and then forgetBlob.
 */
export function collectableBlobs(db: ProjectDb, now: number, limit: number): BlobKey[] {
  return write(db, (c) =>
    immediate(c, (tx) => {
      tx.query(
        `UPDATE blobs SET state='deleting', reserved=0
                 WHERE rowid IN (
                   SELECT b.rowid FROM blobs b
                   WHERE b.state IN ('ready','uploading')
                     AND NOT EXISTS (SELECT 1 FROM blob_pins p
                                     WHERE p.sha256=b.sha256 AND p.generation=b.generation AND p.until>?1)
                     AND NOT EXISTS (SELECT 1 FROM attachments a
                                     WHERE a.sha256=b.sha256 AND a.generation=b.generation AND a.expired_at IS NULL)
                   LIMIT ?2)`,
      ).run(now, limit);
      return tx
        .query<BlobKey, [number]>(
          "SELECT sha256, generation FROM blobs WHERE state='deleting' LIMIT ?1",
        )
        .all(limit);
    }),
  );
}

/** Drop a `deleting` blob's manifest after its bytes are gone. */
export function forgetBlob(db: ProjectDb, sha256: string, generation: number): void {
  write(db, (c) =>
    immediate(c, (tx) => {
      const { changes } = tx
        .query("DELETE FROM blobs WHERE sha256=?1 AND generation=?2 AND state='deleting'")
        .run(sha256, generation);
      if (changes === 0) return;
      tx.query("DELETE FROM blob_pins WHERE sha256=?1 AND generation=?2").run(sha256, generation);
      if (tx.query("SELECT 1 FROM blobs WHERE sha256=?1").get(sha256) === null) {
        tx.query("DELETE FROM blob_access WHERE sha256=?1").run(sha256);
      }
    }),
  );
}

/**
 * Live messages that attach content `sha256`, newest first, one page of at
 * most `limit` with seq below `before` (paged to the end by callers that look
 * for one they can read).
 */
export function messagesWithBlob(
  db: ProjectDb,
  sha256: string,
  before: number | null,
  limit: number,
): { message_id: string; seq: number }[] {
  return read(db, (c) =>
    c
      .query<{ message_id: string; seq: number }, [string, number, number]>(
        `SELECT a.message_id AS message_id, m.seq AS seq FROM attachments a JOIN messages m ON m.id = a.message_id
                 WHERE a.sha256=?1 AND a.expired_at IS NULL AND m.deleted_at IS NULL AND m.seq < ?2
                 ORDER BY m.seq DESC LIMIT ?3`,
      )
      .all(sha256, before ?? Number.MAX_SAFE_INTEGER, limit),
  );
}

/** Stored bytes of the project: sealed compressed plus open reservations. */
export function storageUsed(db: ProjectDb): number {
  return read(db, usedTx);
}
