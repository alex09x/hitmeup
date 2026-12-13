/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Read an agent's report without extending its access to the Runner's files
// (crates/hmu/src/runner_report.rs). The Run folder is pinned before the
// agent starts; the report is read from that very folder, never through a
// link, a second name of another file, or past a size bound.

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { maskRegistered } from "@hitmeup/proto";

const REPORT_BYTES = 64 * 1024;

/** A Run folder as it was when it was pinned. */
export interface Pinned {
  path: string;
  fd: number;
  dev: number;
  ino: number;
}

/** Pin the Run folder before starting the agent (no link is followed). */
export function openDir(path: string): Pinned {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const s = fstatSync(fd);
  return { path, fd, dev: s.dev, ino: s.ino };
}

export function closeDir(p: Pinned): void {
  try {
    closeSync(p.fd);
  } catch {
    // Closed already.
  }
}

/** The folder to open names in: the pinned one itself (Linux), or its path while it is still that folder. */
function base(p: Pinned): string {
  if (process.platform === "linux") return `/proc/self/fd/${p.fd}`;
  const s = lstatSync(p.path);
  if (!s.isDirectory() || s.dev !== p.dev || s.ino !== p.ino)
    throw new Error("Invalid Run report file");
  return p.path;
}

/** The agent's `report.md`. */
export const readReport = (p: Pinned) => maskRegistered(readNamed(p, "report.md", REPORT_BYTES));

/** Free text in the Run end. Keep the fields used to identify and settle the Run intact. */
export function maskEndText<T extends Record<string, unknown>>(end: T): T {
  const { report, failed, infrastructure } = end;
  return {
    ...end,
    ...(typeof report === "string" ? { report: maskRegistered(report) } : {}),
    ...(typeof failed === "string" ? { failed: maskRegistered(failed) } : {}),
    ...(typeof infrastructure === "string"
      ? { infrastructure: [...maskRegistered(infrastructure)].slice(0, 500).join("") }
      : {}),
  };
}

/** File `name` of the pinned folder: a regular file with one name, at most `max` bytes, UTF-8. */
export function readNamed(p: Pinned, name: string, max: number): string {
  const fd = openSync(
    join(base(p), name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || s.size > max) throw new Error("Invalid Run report file");
    const buf = Buffer.alloc(max + 1);
    let n = 0;
    for (;;) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      if (got === 0) break;
      n += got;
      if (n > max) throw new Error("Run report is too large");
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
}
