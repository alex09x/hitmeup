/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Files only their owner may read, such as logins and outboxes
// (crates/hitmeup-client/src/private_file.rs): a private directory (0700)
// and whole-file atomic writes (0600).

import {
  closeSync,
  fchmodSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

let counter = 0;

/** A temp file name no other save uses: pid, time and a process counter. */
const uniqueTmp = (dir: string, name: string) =>
  join(dir, `.${name}.${process.pid}.${process.hrtime.bigint()}.${counter++}.tmp`);

const errno = (e: unknown) => (e as NodeJS.ErrnoException).code;
const why = (e: unknown) => (e as Error).message;

/**
 * A body written and synced to its own temp file, not yet in place: the slow
 * part of a save done, the commit (one rename) left to the caller, who may
 * decide under its own lock. Disposed uncommitted (`using`), the temp file
 * goes and the target is untouched.
 */
export class Staged implements Disposable {
  #done = false;

  constructor(
    readonly tmp: string,
    readonly target: string,
  ) {}

  /** Put the staged body in place (one rename). */
  commit(): void {
    this.#done = true;
    try {
      renameSync(this.tmp, this.target);
    } catch (e) {
      rmSync(this.tmp, { force: true });
      throw new Error(`cannot save ${this.target}: ${why(e)}`);
    }
  }

  [Symbol.dispose](): void {
    if (!this.#done) rmSync(this.tmp, { force: true });
    this.#done = true;
  }
}

/**
 * `body` staged for `<dir>/<name>`: a fresh temp file created exclusively
 * (an existing file or symlink at that path is never reused or followed),
 * mode 0600, synced.
 */
export function stage(dir: string, name: string, body: Uint8Array | string): Staged {
  createDir(dir);
  const target = join(dir, name);
  const tmp = uniqueTmp(dir, name);
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  try {
    const fd = openSync(tmp, "wx", 0o600);
    try {
      // The umask can only remove bits; set the mode explicitly anyway.
      fchmodSync(fd, 0o600);
      for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    rmSync(tmp, { force: true });
    throw new Error(`cannot save ${target}: ${why(e)}`);
  }
  return new Staged(tmp, target);
}

/** Write `<dir>/<name>` atomically with owner-only permissions; the last rename wins whole. */
export function save(dir: string, name: string, body: Uint8Array | string): void {
  using staged = stage(dir, name, body);
  staged.commit();
}

/** Create `dir` (mode 0700) if it does not exist. */
export function createDir(dir: string): void {
  try {
    if (statSync(dir).isDirectory()) return;
  } catch {
    // Not there yet.
  }
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (e) {
    throw new Error(`cannot create ${dir}: ${why(e)}`);
  }
}

/** `<dir>/<name>` as JSON; undefined if there is no such file. */
export function loadJson(dir: string, name: string): unknown {
  const file = join(dir, name);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if (errno(e) === "ENOENT") return undefined;
    throw new Error(`cannot read ${file}: ${why(e)}`);
  }
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`${file} is damaged: ${why(e)}`);
  }
}

/** Remove `<dir>/<name>`; no such file is fine. */
export function remove(dir: string, name: string): void {
  const file = join(dir, name);
  try {
    rmSync(file);
  } catch (e) {
    if (errno(e) !== "ENOENT") throw new Error(`cannot remove ${file}: ${why(e)}`);
  }
}
