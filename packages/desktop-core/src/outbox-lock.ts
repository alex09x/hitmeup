/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// One writer per outbox: an OS lock (`flock`) on its lock file, as Rust's
// `File::try_lock` takes it. The system lets it go when the file is closed
// or the process ends, so a crashed app leaves no stale lock; a second open
// in this process or another fails at once. The lock file itself is never
// removed: removing its path would let two openers lock two different
// files of one name.

import { dlopen, FFIType, read } from "bun:ffi";
import { closeSync, openSync } from "node:fs";

const LOCK_EX = 2;
const LOCK_NB = 4;
/** EWOULDBLOCK: 35 on macOS, 11 on Linux. */
const WOULD_BLOCK = new Set([11, 35]);

interface Libc {
  flock(fd: number, op: number): number;
  errno(): number;
}

function libc(): Libc {
  const mac = process.platform === "darwin";
  const errnoAt = mac ? "__error" : "__errno_location";
  const { symbols } = dlopen(mac ? "libSystem.B.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    [errnoAt]: { args: [], returns: FFIType.ptr },
  });
  const at = symbols[errnoAt] as () => number;
  return {
    flock: (fd, op) => symbols.flock(fd, op) as number,
    errno: () => read.i32(at() as never, 0),
  };
}

let lib: Libc | undefined;

/** A held lock; `release` lets it go. */
export class Lock {
  constructor(readonly fd: number) {}

  release(): void {
    closeSync(this.fd);
  }
}

function opened(path: string): number {
  try {
    return openSync(path, "a", 0o600);
  } catch (e) {
    throw new Error(`cannot open ${path}: ${(e as Error).message}`);
  }
}

/**
 * Lock `path` (created if missing) for this holder alone; the error `busy`
 * when another holder has it, in this process or another.
 */
export function tryLock(path: string, busy: string): Lock {
  const fd = opened(path);
  lib ??= libc();
  if (lib.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
    const errno = lib.errno();
    closeSync(fd);
    throw new Error(WOULD_BLOCK.has(errno) ? busy : `cannot lock ${path}: errno ${errno}`);
  }
  return new Lock(fd);
}

/** Lock `path` (created if missing), waiting while another holder has it (a short read-modify-write). */
export function lockWait(path: string): Lock {
  const fd = opened(path);
  lib ??= libc();
  if (lib.flock(fd, LOCK_EX) !== 0) {
    const errno = lib.errno();
    closeSync(fd);
    throw new Error(`cannot lock ${path}: errno ${errno}`);
  }
  return new Lock(fd);
}
