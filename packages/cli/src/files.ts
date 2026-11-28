/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Attachments from the command line (crates/hmu/src/files.rs): `send --file`
// uploads each file's content first, by its SHA-256, and attaches it by name;
// `read --file` prints one attachment's content, raw.

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { basename } from "node:path";
import { type Client, ClientError } from "@hitmeup/client";
import { DEFAULT_LIMITS } from "@hitmeup/proto";
import { call, fail } from "./failure.ts";
import { at, type Json, list } from "./json.ts";

const MIME: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  log: "text/plain",
  json: "application/json",
  csv: "text/csv",
  yaml: "application/yaml",
  yml: "application/yaml",
  diff: "text/x-diff",
  patch: "text/x-diff",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  pdf: "application/pdf",
};

/** The content type for a file name. */
export function mimeOf(name: string): string {
  const dot = name.lastIndexOf(".");
  const ext = dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
  return (Object.hasOwn(MIME, ext) ? MIME[ext] : undefined) ?? "application/octet-stream";
}

/**
 * The content of `path` if it is a regular file of at most `max` bytes. The
 * open never blocks (a FIFO swapped in after a check cannot hang it), the
 * opened handle is what is checked, and never more than `max` bytes are read.
 */
export function readRegular(path: string, max: number): Uint8Array {
  const io = (e: unknown) => fail("client.io", `${path}: ${(e as Error).message}`);
  const notRegular = () => fail("client.usage", `${path} is not a regular file`);
  const tooBig = () => fail("limits.attachment_too_large", `${path} is over ${max} bytes`);
  let fd: number;
  try {
    // A quick look first, for a clear message in the common case.
    if (!statSync(path).isFile()) throw notRegular();
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (e) {
    throw e instanceof Error && e.name === "Failure" ? e : io(e);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw notRegular();
    if (st.size > max) throw tooBig();
    const buf = new Uint8Array(Math.min(st.size, max) + 1);
    let n = 0;
    for (;;) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      n += got;
      if (got === 0 || n === buf.length) break;
    }
    // A file that grew meanwhile is refused, not read on.
    if (n > max || n > st.size) throw tooBig();
    return buf.slice(0, n);
  } finally {
    closeSync(fd);
  }
}

/** Upload `bytes` to project `p` as the file `name`; the attachment to send. */
export async function uploadBytes(c: Client, p: string, name: string, bytes: Uint8Array) {
  const max = DEFAULT_LIMITS.attachmentBytes;
  if (bytes.length > max) throw fail("limits.attachment_too_large", `${name} is over ${max} bytes`);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await call(c.uploadBlob(p, sha256, bytes, mimeOf(name)));
  return { name, sha256 };
}

/** Upload the file at `path` to project `p`; the attachment to send (`{name, sha256}`). */
export async function upload(c: Client, p: string, path: string) {
  const name = basename(path);
  if (name === "" || name === "." || name === "..") {
    throw fail("client.usage", `${path} has no file name`);
  }
  return uploadBytes(c, p, name, readRegular(path, DEFAULT_LIMITS.attachmentBytes));
}

/**
 * The content of attachment `name` of message `m`, at most `max` bytes: a
 * larger file is refused before it is downloaded (by its listed size) and
 * while it arrives (by the bytes received).
 */
export async function content(c: Client, p: string, m: Json, name: string, max: number) {
  const a = list(m, "attachments").find((x) => at(x, "name") === name);
  if (a === undefined) {
    throw fail("client.no_attachment", `the message has no attachment ${JSON.stringify(name)}`);
  }
  if (at(a, "expired") === true) throw fail("client.attachment_expired", `${name} expired`);
  const tooBig = () => fail("limits.attachment_too_large", `${name} is over ${max} bytes`);
  const size = at(a, "size");
  if (typeof size === "number" && size > max) throw tooBig();
  const sha = at(a, "sha256");
  try {
    return await c.downloadBlob(p, typeof sha === "string" ? sha : "", max);
  } catch (e) {
    if (e instanceof ClientError && e.kind === "protocol" && e.detail.includes("larger than")) {
      throw tooBig();
    }
    return call(Promise.reject(e));
  }
}
