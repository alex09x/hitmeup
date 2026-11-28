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

import type { Database } from "bun:sqlite";
import { open, Readers } from "../conn.ts";
import { wrap } from "../error.ts";
import * as migrate from "../migrate.ts";
import { BLOBS } from "../schema/index.ts";

/** The bytes store of one project. */
export class BlobBytes {
  private readonly writer: Database;
  private readonly readers: Readers;

  private constructor(path: string, writer: Database) {
    this.writer = writer;
    this.readers = new Readers(path);
  }

  /** Open (creating if needed) `blobs.db` at `path`. */
  static open(path: string): BlobBytes {
    const c = open(path);
    try {
      wrap(() => migrate.run(c, path, BLOBS));
    } catch (e) {
      c.close();
      throw e;
    }
    return new BlobBytes(path, c);
  }

  private write<T>(f: (db: Database) => T): T {
    return wrap(() => f(this.writer));
  }

  /** Store chunk `idx` of `(sha256, generation)` (replacing a retry). */
  putChunk(sha256: string, generation: number, idx: number, data: Uint8Array): void {
    this.write((c) =>
      c
        .query("INSERT OR REPLACE INTO chunks(sha256, generation, idx, data) VALUES (?1,?2,?3,?4)")
        .run(sha256, generation, idx, data),
    );
  }

  /** Chunk `idx`, compressed as stored. */
  chunk(sha256: string, generation: number, idx: number): Uint8Array | null {
    return this.readers.with(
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
  generations(after: readonly [string, number] | null, limit: number): [string, number][] {
    const [s, g] = after ?? ["", 0];
    return this.readers.with((c) =>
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
  stats(sha256: string, generation: number): [number, number] {
    return this.readers.with((c) => {
      const r = c
        .query<{ n: number; bytes: number }, [string, number]>(
          "SELECT COUNT(*) AS n, COALESCE(SUM(length(data)), 0) AS bytes FROM chunks WHERE sha256=?1 AND generation=?2",
        )
        .get(sha256, generation);
      return [r?.n ?? 0, r?.bytes ?? 0];
    });
  }

  /** Remove every chunk of `(sha256, generation)` (idempotent). */
  delete(sha256: string, generation: number): void {
    this.write((c) =>
      c.query("DELETE FROM chunks WHERE sha256=?1 AND generation=?2").run(sha256, generation),
    );
  }

  /** Give freed pages back (bounded steps of incremental vacuum). */
  vacuumStep(pages: number): void {
    this.write((c) => c.run(`PRAGMA incremental_vacuum(${Math.trunc(pages)});`));
  }

  close(): void {
    this.readers.close();
    this.writer.close();
  }
}
