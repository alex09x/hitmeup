/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Attachment bytes in and out (hitmeup-server blob_io.rs):
// - `store`: reserve the project's storage for the worst case, stream the
//   bytes in 1 MB chunks (each zstd-compressed into blobs.db) while hashing
//   the original, seal only if the SHA-256 and the size match; any failure
//   drops that generation. The same content is kept once.
// - `serve`: pin the ready generation while it streams (released when the
//   body ends or is cancelled), `Range: bytes=a-b` gives 206; always
//   `attachment` and `nosniff`.

import { createHash } from "node:crypto";
import { ulid } from "@hitmeup/proto";
import { chunk, deleteChunks, putChunk } from "@hitmeup/store/src/project/blob-bytes.ts";
import {
  abortBlob,
  type Blob,
  DOWNLOAD_PIN_MS,
  forgetBlob,
  pinDownload,
  reserveBlob,
  sealBlob,
  unpinBlob,
  uploadOpen,
} from "@hitmeup/store/src/project/blobs.ts";
import { bytes, now as dbNow, type ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { internal, invalid } from "./errors.ts";
import { type AppState, now as stNow } from "./state.ts";

/** Bytes of the original per stored chunk. */
export const CHUNK = 1024 * 1024;

/** zstd's worst-case compressed size of `n` bytes (ZSTD_COMPRESSBOUND). */
const bound = (n: number) => n + (n >>> 8) + (n < 128 * 1024 ? (128 * 1024 - n) >>> 11 : 0);

/**
 * The storage an upload of `size` bytes holds while it streams: the worst
 * case once compressed (an empty file is one empty chunk).
 */
export function reservation(size: number): number {
  const full = Math.floor(size / CHUNK);
  const rest = size % CHUNK;
  return full * bound(CHUNK) + (rest > 0 || size === 0 ? bound(rest) : 0);
}

const unzip = (z: Uint8Array) => new Uint8Array(Bun.zstdDecompressSync(z));

/** Stream `body` into blobs.db; `[size, compressed]` when the bytes match the declared size and the SHA-256. */
async function streamIn(
  db: ProjectDb,
  blob: Blob,
  body: ReadableStream<Uint8Array> | null,
  declared: number,
) {
  const hasher = createHash("sha256");
  let buf = new Uint8Array(CHUNK);
  let fill = 0;
  let [size, compressed, idx] = [0, 0, 0];
  const mismatch = () =>
    invalid("The bytes don't match: the SHA-256 or the size differs from what was declared.");
  const flush = (data: Uint8Array) => {
    // Fenced: a collected upload's writer never appends again.
    if (!uploadOpen(db, blob.sha256, blob.generation)) {
      throw invalid("The upload took too long and was dropped.").withHint("Upload the file again.");
    }
    const z = new Uint8Array(Bun.zstdCompressSync(data, { level: 3 }));
    putChunk(bytes(db), blob.sha256, blob.generation, idx, z);
    compressed += z.length;
    idx += 1;
  };
  const reader = body?.getReader();
  while (reader !== undefined) {
    let part: { done: boolean; value?: Uint8Array | undefined };
    try {
      part = await reader.read();
    } catch (e) {
      throw invalid(`The upload broke off: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (part.done || part.value === undefined) break;
    const data = part.value;
    size += data.length;
    if (size > declared) {
      await reader.cancel().catch(() => {});
      throw mismatch();
    }
    hasher.update(data);
    let at = 0;
    while (at < data.length) {
      const take = Math.min(CHUNK - fill, data.length - at);
      buf.set(data.subarray(at, at + take), fill);
      fill += take;
      at += take;
      if (fill === CHUNK) {
        flush(buf);
        buf = new Uint8Array(CHUNK);
        fill = 0;
      }
    }
  }
  if (fill > 0 || idx === 0) flush(buf.subarray(0, fill));
  if (size !== declared || hasher.digest("hex") !== blob.sha256) throw mismatch();
  return [size, compressed] as const;
}

/** Drop generation `g` of `sha`: its bytes and its manifest. */
function drop(db: ProjectDb, sha: string, g: number) {
  deleteChunks(bytes(db), sha, g);
  forgetBlob(db, sha, g);
}

/**
 * Store `declared` bytes of content `sha` (`mime`) from `body` as
 * `principal`'s upload into `db`: the blob kept, and whether the content was
 * there already.
 */
export async function store(
  st: AppState,
  db: ProjectDb,
  principal: string,
  sha: string,
  mime: string | null,
  body: ReadableStream<Uint8Array> | null,
  declared: number,
): Promise<[Blob, boolean]> {
  const storage = st.msgLimits.projectStorage;
  const blob = reserveBlob(
    db,
    sha,
    declared,
    reservation(declared),
    mime,
    principal,
    storage,
    stNow(st),
  );
  let sealed: ReturnType<typeof sealBlob>;
  try {
    const [size, compressed] = await streamIn(db, blob, body, declared);
    sealed = sealBlob(db, sha, blob.generation, size, compressed, storage, stNow(st));
  } catch (e) {
    // Any failure drops this generation's bytes: it is never reused, so this can't touch another upload.
    try {
      abortBlob(db, sha, blob.generation);
      drop(db, sha, blob.generation);
    } catch {}
    throw e;
  }
  if ("new" in sealed) return [sealed.new, false];
  // Stored once: this copy's bytes go now.
  drop(db, sha, blob.generation);
  return [sealed.existing, true];
}

/** The whole content of ready `blob` (the caller keeps it within the attachment limit). */
export function readAll(db: ProjectDb, blob: Blob): Uint8Array {
  const n = Math.max(1, Math.ceil(blob.size / CHUNK));
  const out = new Uint8Array(blob.size);
  let at = 0;
  for (let i = 0; i < n; i++) {
    const z = chunk(bytes(db), blob.sha256, blob.generation, i);
    if (z === null) throw internal("a chunk is missing");
    const data = unzip(z);
    out.set(data.subarray(0, Math.max(0, Math.min(data.length, blob.size - at))), at);
    at += data.length;
  }
  return out;
}

/** `Range: bytes=a-b` (or `a-`) within `size`: the inclusive range. */
function range(header: string | null, size: number): [number, number] | null {
  if (header === null || !header.startsWith("bytes=")) return null;
  const m = /^(\d+)-(\d*)$/.exec(header.slice("bytes=".length));
  if (m === null || size === 0) return null;
  const start = Number(m[1]);
  const end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  return start <= end && end < size ? [start, end] : null;
}

/** Serve ready `blob` (found by a caller allowed to read it), pinned while it streams; null if it stopped being ready. */
export function serve(db: ProjectDb, blob: Blob, headers: Headers, now: number): Response | null {
  const { sha256: sha, generation } = blob;
  const reason = `dl:${ulid()}`;
  if (!pinDownload(db, sha, generation, reason, now)) return null;
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    try {
      unpinBlob(db, sha, generation, reason);
    } catch {
      // It still ends at DOWNLOAD_PIN_MS.
    }
  };
  const size = blob.size;
  const asked = headers.get("range");
  const r = range(asked, size);
  if (r === null && asked !== null && size > 0) {
    release();
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
  }
  const [start, end] = r ?? [0, Math.max(0, size - 1)];
  const len = size === 0 ? 0 : end - start + 1;
  // The transfer may take DOWNLOAD_PIN_MS; its pin holds twice that.
  const deadline = now + DOWNLOAD_PIN_MS;
  let i = Math.floor(start / CHUNK);
  const last = Math.floor(end / CHUNK);
  const stream =
    size === 0
      ? null
      : new ReadableStream<Uint8Array>({
          pull(ctl) {
            try {
              if (dbNow(db) > deadline) {
                throw new Error("the download took over an hour and stopped; resume it with Range");
              }
              const z = chunk(bytes(db), sha, generation, i);
              if (z === null) throw new Error("a chunk is missing");
              const data = unzip(z);
              const base = i * CHUNK;
              const from = Math.max(0, start - base);
              const to = Math.min(data.length, end + 1 - base);
              ctl.enqueue(data.slice(Math.min(from, to), to));
              i += 1;
              if (i > last) {
                release();
                ctl.close();
              }
            } catch (e) {
              release();
              ctl.error(e);
            }
          },
          cancel: release,
        });
  if (stream === null) release();
  const h: Record<string, string> = {
    // A type that can't be a header value is served as plain bytes.
    "content-type":
      blob.mime !== null && /^[\x20-\x7e]+$/.test(blob.mime)
        ? blob.mime
        : "application/octet-stream",
    "content-length": String(len),
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
    "content-disposition": "attachment",
  };
  if (r !== null) h["content-range"] = `bytes ${start}-${end}/${size}`;
  return new Response(stream, { status: r !== null ? 206 : 200, headers: h });
}
