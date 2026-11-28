/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Reading an extra root CA file (crates/hitmeup-client/src/ca.rs): opened
// without waiting, so a pipe or a device put in its place cannot block; the
// opened descriptor must be a plain file; at most CA_MAX bytes. A client
// keeps the bytes it checked and never reads the path again.

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { ClientError } from "./error.ts";

/** The largest CA file taken (a chain of certificates is far smaller). */
export const CA_MAX = 1024 * 1024;

/** The CA file at `path`, checked as above. */
export function readCa(path: string): Uint8Array {
  const bad = (why: string) => ClientError.config(`cannot read ${path}: ${why}`);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (e) {
    throw bad((e as Error).message);
  }
  try {
    if (!fstatSync(fd).isFile()) throw bad("not a plain file");
    // One byte more than allowed tells a file that is too large.
    const buf = new Uint8Array(CA_MAX + 1);
    let n = 0;
    for (;;) {
      const got = readSync(fd, buf, n, buf.length - n, null);
      n += got;
      if (got === 0 || n === buf.length) break;
    }
    if (n > CA_MAX) throw bad(`over ${CA_MAX / 1024} KiB`);
    return buf.slice(0, n);
  } finally {
    closeSync(fd);
  }
}
