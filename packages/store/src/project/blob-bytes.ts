/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `blobs.db`: the immutable BYTES of a project's attachments, and nothing
// else (hitmeup-store project/blob_bytes.rs). Rows are keyed by (sha256,
// generation, chunk index); each chunk is up to 1 MB of the original,
// compressed by the caller. The manifests in `project.db` own every blob's
// life. It has its own writer, so a large upload never holds the project's
// message writer.

import { opened, read, type Store, store, write } from "../conn.ts";
import * as migrate from "../migrate.ts";
import { BLOBS } from "../schema/index.ts";
import { seed } from "../template.ts";

/** The bytes store of one project. */
export type BlobBytes = Store & { readonly kind: "blobs" };

/** Open (creating if needed) `blobs.db` at `path`. */
export function openBlobs(path: string): BlobBytes {
  // A test process starts a new one as a copy of a migrated empty one.
  seed("blobs", path, BLOBS, (c, p) => migrate.run(c, p, BLOBS));
  return opened(path, (c) => {
    migrate.run(c, path, BLOBS);
    return { ...store(path, c), kind: "blobs" };
  });
}

/** Store chunk `idx` of `(sha256, generation)` (replacing a retry). */
export function putChunk(
  b: BlobBytes,
  sha256: string,
  generation: number,
  idx: number,
  data: Uint8Array,
): void {
  write(b, (c) =>
    c
      .query("INSERT OR REPLACE INTO chunks(sha256, generation, idx, data) VALUES (?1,?2,?3,?4)")
      .run(sha256, generation, idx, data),
  );
}

/** Chunk `idx`, compressed as stored. */
export function chunk(
  b: BlobBytes,
  sha256: string,
  generation: number,
  idx: number,
): Uint8Array | null {
  return read(
    b,
    (c) =>
      c
        .query<{ data: Uint8Array }, [string, number, number]>(
          "SELECT data FROM chunks WHERE sha256=?1 AND generation=?2 AND idx=?3",
        )
        .get(sha256, generation, idx)?.data ?? null,
  );
}

/**
 * The stored `(sha256, generation)` pairs after `after`, in order, at most
 * `limit` (for the orphan sweep).
 */
export function generations(
  b: BlobBytes,
  after: readonly [string, number] | null,
  limit: number,
): [string, number][] {
  const [s, g] = after ?? ["", 0];
  return read(b, (c) =>
    c
      .query<{ sha256: string; generation: number }, [string, number, number]>(
        `SELECT DISTINCT sha256, generation FROM chunks
               WHERE (sha256, generation) > (?1, ?2) ORDER BY sha256, generation LIMIT ?3`,
      )
      .all(s, g, limit)
      .map((r): [string, number] => [r.sha256, r.generation]),
  );
}

/** How many chunks and compressed bytes `(sha256, generation)` has. */
export function stats(b: BlobBytes, sha256: string, generation: number): [number, number] {
  return read(b, (c) => {
    const r = c
      .query<{ n: number; bytes: number }, [string, number]>(
        "SELECT COUNT(*) AS n, COALESCE(SUM(length(data)), 0) AS bytes FROM chunks WHERE sha256=?1 AND generation=?2",
      )
      .get(sha256, generation);
    return [r?.n ?? 0, r?.bytes ?? 0];
  });
}

/** Remove every chunk of `(sha256, generation)` (idempotent). */
export function deleteChunks(b: BlobBytes, sha256: string, generation: number): void {
  write(b, (c) =>
    c.query("DELETE FROM chunks WHERE sha256=?1 AND generation=?2").run(sha256, generation),
  );
}

/** Give freed pages back (bounded steps of incremental vacuum). */
export function vacuumStep(b: BlobBytes, pages: number): void {
  write(b, (c) => c.run(`PRAGMA incremental_vacuum(${Math.trunc(pages)});`));
}
