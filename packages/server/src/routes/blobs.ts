/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Attachment bytes (hitmeup-server routes/blobs.rs): `PUT` and `GET
// /v1/projects/{p}/blobs/{sha256}`.
// - Upload: `Content-Length` declares the size (at most the attachment
//   limit; the project's storage is reserved for it first). The upload is
//   sealed only if the SHA-256 and the size match. The same content is
//   stored once per project.
// - Download: for those who uploaded these bytes, or who can read a message
//   that has them; `Range: bytes=a-b` gives 206.
// - A credential that may only read can't upload.

import { ApiError } from "@hitmeup/proto";
import type { ServerDb } from "@hitmeup/store";
import { deleteChunks, generations, vacuumStep } from "@hitmeup/store/src/project/blob-bytes.ts";
import {
  blobKnown,
  collectableBlobs,
  forgetBlob,
  readyBlob,
  uploadedBlob,
} from "@hitmeup/store/src/project/blobs.ts";
import { bytes } from "@hitmeup/store/src/project/index.ts";
import { listProjects } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { serve, store } from "../blob-io.ts";
import { invalid } from "../errors.ts";
import { mayReadBlob } from "../messaging/attach.ts";
import { mayUpload } from "../messaging/scope.ts";
import { getProjectDb, type Projects } from "../projects.ts";
import { type AppState, now as stNow } from "../state.ts";
import { inProjectAs } from "./reading.ts";

function checkSha(s: string): string {
  const v = s.toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(v))
    throw invalid("The blob id is the SHA-256 of the content: 64 hex digits.");
  return v;
}

/** An attachment over the limit. */
export const tooLarge = (limit: number) =>
  new ApiError("limits.attachment_too_large", `An attachment is at most ${limit} bytes.`).withHint(
    "Split the file, or attach a smaller excerpt.",
  );

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** `PUT /v1/projects/{p}/blobs/{sha256}`. */
export async function upload(c: Context, st: AppState): Promise<Response> {
  const sha = checkSha(c.req.param("sha") ?? "");
  const limit = st.msgLimits.attachmentBytes;
  // The size up front; a request with neither a length nor a chunked body has no body at all.
  const length = c.req.header("content-length");
  let declared: number | null = null;
  if (length !== undefined) declared = /^\d+$/.test(length) ? Number(length) : null;
  else if (c.req.header("transfer-encoding") === undefined) declared = 0;
  if (declared === null || !Number.isSafeInteger(declared)) {
    throw invalid("Send `Content-Length`: the size of the file.");
  }
  if (declared > limit) throw tooLarge(limit);
  const type = c.req.header("content-type");
  const mime = type !== undefined && type.length <= 100 && !CONTROL.test(type) ? type : null;
  const ip = inProjectAs(c, st);
  if (!mayUpload(ip.scope)) {
    throw ApiError.scopeForbidden().withHint(
      "This token's scope is read-only; uploads need a post grant.",
    );
  }
  const [b, existing] = await store(st, ip.db, ip.me.id, sha, mime, c.req.raw.body, declared);
  return c.json(
    { sha256: b.sha256, size: b.size, compressed: b.compressed, mime: b.mime, existing },
    201,
  );
}

/** `GET /v1/projects/{p}/blobs/{sha256}`. */
export function download(c: Context, st: AppState): Response {
  const sha = checkSha(c.req.param("sha") ?? "");
  const missing = () => ApiError.addressNotFound(`blob ${sha}`);
  const ip = inProjectAs(c, st);
  const blob = readyBlob(ip.db, sha);
  if (blob === null) throw missing();
  // Within the credential's ceiling on both paths: its own upload needs a
  // credential that may upload; another's file needs a message it may read.
  const own = mayUpload(ip.scope) && uploadedBlob(ip.db, sha, ip.me.id);
  if (!own && mayReadBlob(ip, sha) === null) throw missing();
  // Pinned only if still ready, released when the body ends or is cancelled.
  const r = serve(ip.db, blob, c.req.raw.headers, stNow(st));
  if (r === null) throw missing();
  return r;
}

/**
 * Collect what no message or pin needs any more, in every project: mark,
 * delete the bytes, forget; then orphan bytes no manifest names. Idempotent;
 * a bounded batch per project.
 */
export function collect(server: ServerDb, projects: Projects, now: number): number {
  let n = 0;
  for (const p of listProjects(server)) {
    const db = getProjectDb(projects, p.id);
    for (const k of collectableBlobs(db, now, 100)) {
      deleteChunks(bytes(db), k.sha256, k.generation);
      forgetBlob(db, k.sha256, k.generation);
      n += 1;
    }
    // Orphans: bytes no manifest names. A live upload always has its manifest first, so it is never one.
    let after: [string, number] | null = null;
    for (;;) {
      const page = generations(bytes(db), after, 500);
      const last = page.at(-1);
      if (last === undefined) break;
      for (const [sha, g] of page) {
        if (!blobKnown(db, sha, g)) {
          deleteChunks(bytes(db), sha, g);
          n += 1;
        }
      }
      after = last;
    }
    if (n > 0) vacuumStep(bytes(db), 1000);
  }
  return n;
}
