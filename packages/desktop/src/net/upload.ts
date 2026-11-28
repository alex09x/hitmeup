/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Uploading a chosen file on the network side (crates/hitmeup-desktop
// src/bridge_upload.rs, the Interactions board): read, hashed, sent in pieces
// with how far it is said about five times a second, then arrived or why not.
// Cancel stops it at once. At most two files are held in memory at once
// across all chats; a file is read only if it is a plain file, and never more
// than the limit plus one byte; a stall of a minute is an interruption; each
// attempt is unregistered before its outcome is said; the server's typed
// answer decides retry (busy, failed) against refusal (size, storage,
// permission); a lost sign-in asks to sign in again.

import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { extname } from "node:path";
import { type ClientError, uploadBlobCounted } from "@hitmeup/client";
import { refusal, type State } from "@hitmeup/desktop-core/src/attach.ts";
import { DEFAULT_LIMITS } from "@hitmeup/proto";
import type { Cmd } from "../protocol.ts";
import type { Net } from "./net.ts";
import { arrived, interrupted, reading, refused, sending } from "./upload-state.ts";

/** What became of uploading a file. */
export type UploadState = State;

/** How often how far it is, is said (ms). */
const TICK_MS = 200;
/** No byte taken for this long: interrupted (ms). */
const STALL_MS = 60_000;
/** How many uploads may hold their file in memory at once. */
const SLOTS = 2;

let seq = 0;
let free = SLOTS;
const waiting: (() => void)[] = [];

async function slot(stop: AbortSignal): Promise<(() => void) | undefined> {
  while (free === 0) {
    await new Promise<void>((r) => {
      waiting.push(r);
      stop.addEventListener("abort", () => r(), { once: true });
    });
    if (stop.aborted) return undefined;
  }
  free -= 1;
  return () => {
    free += 1;
    waiting.shift()?.();
  };
}

const say = (net: Net, file: number, state: UploadState) => net.send({ e: "upload", file, state });

export function handleUpload(net: Net, c: Cmd): void {
  if (c.c === "upload") {
    seq += 1;
    const attempt = seq;
    const stop = new AbortController();
    net.uploads.get(c.file)?.stop.abort();
    net.uploads.set(c.file, { attempt, stop });
    void upload(net, c.project, c.file, c.path, c.size, stop.signal).then((end) => {
      if (net.uploads.get(c.file)?.attempt !== attempt) return;
      net.uploads.delete(c.file);
      say(net, c.file, end);
    });
  } else if (c.c === "cancel_upload") {
    net.uploads.get(c.file)?.stop.abort();
    net.uploads.delete(c.file);
  }
}

/** The file at `path` if it is a plain file of `size` bytes within `limit`; never reads more than `limit + 1` bytes. */
async function read(path: string, size: number, limit: number): Promise<Uint8Array | string> {
  try {
    // Not a plain file: refused before it is opened (a FIFO's open would wait).
    if (!(await fs.stat(path)).isFile()) return "It is not a plain file.";
    const f = await fs.open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      if (!(await f.stat()).isFile()) return "It is not a plain file.";
      const buf = new Uint8Array(limit + 1);
      let len = 0;
      for (;;) {
        const { bytesRead } = await f.read(buf, len, buf.length - len, null);
        if (bytesRead === 0) break;
        len += bytesRead;
        if (len > limit) return `It is over the ${limit / (1024 * 1024)} MiB limit now.`;
      }
      if (len !== size) return "It changed since it was chosen; choose it again.";
      return buf.subarray(0, len);
    } finally {
      await f.close();
    }
  } catch (e) {
    return `Can't read it: ${(e as Error).message}`;
  }
}

/** What became of uploading: arrived, or why not (progress said on the way). */
async function upload(
  net: Net,
  project: string,
  file: number,
  path: string,
  size: number,
  stop: AbortSignal,
): Promise<UploadState> {
  say(net, file, reading());
  // One of the worker-wide slots, held until the upload ends.
  const release = await slot(stop);
  if (release === undefined) return interrupted("Upload interrupted.");
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    const content = await read(path, size, DEFAULT_LIMITS.attachmentBytes);
    if (typeof content === "string") return refused(content);
    const sha = createHash("sha256").update(content).digest("hex");
    let sent = 0;
    say(net, file, sending(0));
    let last = 0;
    let still = 0;
    const stalled = new Promise<UploadState>((r) => {
      timer = setInterval(() => {
        if (stop.aborted) return;
        still = sent === last ? still + TICK_MS : 0;
        last = sent;
        if (still >= STALL_MS) r(interrupted("Upload stalled; nothing went for a minute."));
        else say(net, file, sending(sent));
      }, TICK_MS);
    });
    const put = uploadBlobCounted(net.client, project, sha, content, mimeOf(path), (n) => {
      sent = n;
    }).then(
      (): UploadState => arrived(sha),
      (e) => outcome(net, e),
    );
    return await Promise.race([put, stalled]);
  } finally {
    clearInterval(timer);
    release();
  }
}

/** A failed upload by the server's typed answer. */
function outcome(net: Net, e: unknown): UploadState {
  const err = e as ClientError;
  if (err.isAuth) {
    net.failed("", e);
    return interrupted("Signed out; sign in again, then Retry.");
  }
  const s = err.server;
  if (
    s !== undefined &&
    (s.retryable || s.status === 429 || (s.status >= 500 && s.status !== 507))
  ) {
    const wait = s.retry_after_s ? ` Try again in ${s.retry_after_s} s.` : "";
    return interrupted(`The server is busy.${wait}`);
  }
  const why = refusal(err.message)[0];
  return s === undefined ? interrupted(why) : refused(why);
}

/** A content type from the name's extension; the server keeps it as given. */
export function mimeOf(path: string): string {
  const types: Record<string, string> = {
    txt: "text/plain",
    log: "text/plain",
    md: "text/plain",
    json: "application/json",
    yaml: "application/yaml",
    yml: "application/yaml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    pdf: "application/pdf",
    zip: "application/zip",
  };
  return types[extname(path).slice(1).toLowerCase()] ?? "application/octet-stream";
}
