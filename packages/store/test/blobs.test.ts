/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Blob manifests and bytes (hitmeup-store tests/blobs.rs): reserve within
// quota, seal (stored once per project), access only by upload, and
// idempotent collection of what nothing needs.

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { chunk, deleteChunks, putChunk, stats, vacuumStep } from "../src/project/blob-bytes.ts";
import {
  type BlobKey,
  collectableBlobs,
  forgetBlob,
  pinDownload,
  readyBlob,
  reserveBlob,
  sealBlob,
  storageUsed,
  UPLOAD_PIN_MS,
  unpinBlob,
  uploadedBlob,
  uploadOpen,
} from "../src/project/blobs.ts";
import { bytes, createProject, type ProjectDb } from "../src/project/index.ts";
import { tempDir, thrown } from "./support.ts";

const SHA = "aa11";
const text = (s: string) => new TextEncoder().encode(s);
const pdb = (): ProjectDb => createProject(join(tempDir(), "project.db"), "P1");
const sorted = (keys: BlobKey[]) => [...keys].sort((a, b) => a.sha256.localeCompare(b.sha256));

describe("blobs", () => {
  test("uploads are reserved within the quota and stored once", () => {
    const db = pdb();
    // 100 bytes of storage: a 60-byte reservation fits, a second doesn't
    // while the first is open.
    const a = reserveBlob(db, SHA, 60, 60, "text/plain", "A", 100, 1);
    expect([a.generation, a.state]).toEqual([1, "uploading"]);
    expect(thrown(() => reserveBlob(db, "bb22", 60, 60, null, "B", 100, 2)).detail).toEqual({
      kind: "storage_full",
      limit: 100,
    });
    // Sealed at 20 compressed bytes: the reservation is released.
    putChunk(bytes(db), SHA, 1, 0, text("compressed"));
    const s = sealBlob(db, SHA, 1, 60, 20, 1_000_000, 3);
    expect("new" in s && s.new.state === "ready" && s.new.compressed === 20).toBe(true);
    expect(storageUsed(db)).toBe(20);
    expect(uploadedBlob(db, SHA, "A")).toBe(true);
    expect(uploadedBlob(db, SHA, "B")).toBe(false);
    // B uploads the same content: kept once, B gets access, its copy goes.
    expect(reserveBlob(db, SHA, 60, 60, null, "B", 100, 4).generation).toBe(2);
    const again = sealBlob(db, SHA, 2, 60, 20, 1_000_000, 5);
    expect("existing" in again && again.existing.generation === 1).toBe(true);
    expect(uploadedBlob(db, SHA, "B")).toBe(true);
    expect(readyBlob(db, SHA)?.generation).toBe(1);
    expect(storageUsed(db)).toBe(20);
    // Sealing twice, or an unknown upload, is refused.
    expect(thrown(() => sealBlob(db, SHA, 2, 60, 20, 1_000_000, 6)).kind).toBe("not_found");
  });

  test("collection takes only what nothing needs", () => {
    const db = pdb();
    const b = bytes(db);
    reserveBlob(db, SHA, 10, 10, null, "A", 1000, 1);
    putChunk(b, SHA, 1, 0, text("x"));
    sealBlob(db, SHA, 1, 10, 1, 1_000_000, 2);
    // An abandoned upload.
    reserveBlob(db, "cc33", 10, 10, null, "A", 1000, 1);
    // Pinned (fresh uploads): nothing is collected.
    expect(collectableBlobs(db, 3, 10)).toEqual([]);
    // After the pin: both go, marked deleting first.
    const later = 1 + UPLOAD_PIN_MS + 1;
    const gone = sorted(collectableBlobs(db, later, 10));
    expect(gone).toEqual([
      { sha256: SHA, generation: 1 },
      { sha256: "cc33", generation: 2 },
    ]);
    expect(readyBlob(db, SHA)).toBeNull();
    for (const g of gone) {
      deleteChunks(b, g.sha256, g.generation);
      deleteChunks(b, g.sha256, g.generation);
      forgetBlob(db, g.sha256, g.generation);
      forgetBlob(db, g.sha256, g.generation);
    }
    expect(stats(b, SHA, 1)).toEqual([0, 0]);
    expect(uploadedBlob(db, SHA, "A")).toBe(false);
    expect(collectableBlobs(db, later, 10)).toEqual([]);
    // A re-upload after deletion gets a NEW generation, never a reused one.
    expect(reserveBlob(db, SHA, 10, 10, null, "A", 1000, later).generation).toBe(3);
  });

  test("bytes round-trip by chunk", () => {
    const b = bytes(pdb());
    putChunk(b, SHA, 1, 0, text("one"));
    putChunk(b, SHA, 1, 1, text("two!"));
    putChunk(b, SHA, 1, 1, text("two"));
    expect(chunk(b, SHA, 1, 1)).toEqual(text("two"));
    expect(chunk(b, SHA, 1, 2)).toBeNull();
    expect(stats(b, SHA, 1)).toEqual([2, 6]);
    vacuumStep(b, 10);
  });

  test("a delayed delete never touches a new upload", () => {
    const db = pdb();
    const b = bytes(db);
    reserveBlob(db, SHA, 10, 10, null, "A", 1000, 1);
    putChunk(b, SHA, 1, 0, text("old"));
    sealBlob(db, SHA, 1, 10, 3, 1000, 2);
    const later = 1 + UPLOAD_PIN_MS + 1;
    // The collector marks generation 1; its cleanup is delayed.
    expect(collectableBlobs(db, later, 10)).toEqual([{ sha256: SHA, generation: 1 }]);
    // Meanwhile another path forgets it, and the content is uploaded again.
    deleteChunks(b, SHA, 1);
    forgetBlob(db, SHA, 1);
    const up = reserveBlob(db, SHA, 10, 10, null, "B", 1000, later);
    expect(up.generation).not.toBe(1);
    putChunk(b, SHA, up.generation, 0, text("new"));
    sealBlob(db, SHA, up.generation, 10, 3, 1000, later);
    // The delayed cleanup of generation 1 runs now: the new bytes survive.
    deleteChunks(b, SHA, 1);
    forgetBlob(db, SHA, 1);
    expect(chunk(b, SHA, up.generation, 0)).toEqual(text("new"));
    expect(readyBlob(db, SHA)?.generation).toBe(up.generation);
  });

  test("a download pin keeps a generation, and a collected upload is fenced", () => {
    const db = pdb();
    reserveBlob(db, SHA, 10, 10, null, "A", 1000, 1);
    sealBlob(db, SHA, 1, 10, 3, 1000, 2);
    const later = 1 + UPLOAD_PIN_MS + 1;
    expect(pinDownload(db, SHA, 1, "dl:1", later)).toBe(true);
    expect(collectableBlobs(db, later, 10)).toEqual([]);
    unpinBlob(db, SHA, 1, "dl:1");
    expect(collectableBlobs(db, later, 10)).toEqual([{ sha256: SHA, generation: 1 }]);
    expect(pinDownload(db, SHA, 1, "dl:2", later)).toBe(false);
    // An upload outliving its pin is collected; its writer sees it closed.
    const up = reserveBlob(db, "dd44", 10, 10, null, "A", 1000, 1);
    expect(uploadOpen(db, "dd44", up.generation)).toBe(true);
    collectableBlobs(db, later, 10);
    expect(uploadOpen(db, "dd44", up.generation)).toBe(false);
    expect(thrown(() => sealBlob(db, "dd44", up.generation, 10, 3, 1000, later)).kind).toBe(
      "not_found",
    );
  });

  test("bytes over the reservation must fit the quota", () => {
    const db = pdb();
    // 10 bytes reserved; incompressible content stored as 12: over an
    // 11-byte quota it is refused, under a larger one it seals.
    reserveBlob(db, SHA, 10, 10, null, "A", 11, 1);
    expect(thrown(() => sealBlob(db, SHA, 1, 10, 12, 11, 2)).detail).toEqual({
      kind: "storage_full",
      limit: 11,
    });
    expect("new" in sealBlob(db, SHA, 1, 10, 12, 12, 2)).toBe(true);
    // An empty file with no storage left can't reserve its frame.
    expect(thrown(() => reserveBlob(db, "ee55", 0, 13, null, "A", 12, 3)).detail).toEqual({
      kind: "storage_full",
      limit: 12,
    });
  });
});
