/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Advisory file locks between hmu processes, as Rust's File::lock and
// try_lock take them: flock(2) on an open file, released when the file is
// closed or the process ends. Node has no flock, so it is called from libc
// through Bun's FFI.

import { dlopen, FFIType } from "bun:ffi";
import { closeSync, openSync } from "node:fs";

const LOCK_SH = 1;
const LOCK_EX = 2;
const LOCK_NB = 4;

const libc = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
});

/** A held lock; dispose (or close) to release it. */
export class FileLock implements Disposable {
  #fd: number | undefined;

  constructor(
    fd: number,
    readonly path: string,
  ) {
    this.#fd = fd;
  }

  close(): void {
    if (this.#fd !== undefined) closeSync(this.#fd);
    this.#fd = undefined;
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

function open(path: string): number {
  try {
    return openSync(path, "a", 0o600);
  } catch (e) {
    throw new Error(`cannot open ${path}: ${(e as Error).message}`);
  }
}

/** The lock of `path` (shared: a reader's) if no other holder stands in its way; undefined if one does. */
export function tryLock(path: string, shared = false): FileLock | undefined {
  const fd = open(path);
  if (libc.symbols.flock(fd, (shared ? LOCK_SH : LOCK_EX) | LOCK_NB) === 0)
    return new FileLock(fd, path);
  closeSync(fd);
  return undefined;
}

/** The lock of `path`, waiting while another process holds it (the event loop keeps running). */
export async function lock(path: string, pollMs = 25): Promise<FileLock> {
  for (;;) {
    const held = tryLock(path);
    if (held) return held;
    await Bun.sleep(pollMs);
  }
}

/**
 * The lock of `path`, waited for with no await (a short critical section in
 * synchronous code): polls every `pollMs` and gives up with an error after `timeoutMs`.
 */
export function lockSync(path: string, timeoutMs = 10_000, pollMs = 5): FileLock {
  const until = Date.now() + timeoutMs;
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    const held = tryLock(path);
    if (held) return held;
    if (Date.now() >= until) throw new Error(`cannot take the lock ${path} within ${timeoutMs} ms`);
    Atomics.wait(nap, 0, 0, pollMs);
  }
}
