/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import {
  closeSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

/** Active file size at which the next write goes to a new file (10 MiB). */
export const LOG_MAX_BYTES = 10 * 1024 * 1024;
/** Compressed archives kept next to the active log. */
export const LOG_KEEP_ARCHIVES = 14;

export type RotateOptions = {
  maxBytes?: number;
  keep?: number;
  /** Clock in milliseconds since the epoch; tests pass a controlled one. */
  now?: () => number;
};

/** The calendar day (UTC) of a time, as YYYYMMDD. */
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10).replaceAll("-", "");
const stampOf = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, "").replace(".", "");

export type RotatingLog = {
  write(chunk: Uint8Array): void;
  /** Close the descriptor and open the path again (an outside rotation moved it). */
  reopen(): void;
  close(): void;
};

/**
 * Append-only log with rotation. Before a write, if the active file has reached
 * `maxBytes` or the UTC day changed since the file was started, the file is
 * renamed to `<name>.<stamp>-<nnn>`, gzipped to `<name>.<stamp>-<nnn>.gz`, and a new
 * active file is opened. Archives beyond `keep` are deleted, oldest first.
 */
export function openRotatingLog(path: string, options: RotateOptions = {}): RotatingLog {
  const maxBytes = options.maxBytes ?? LOG_MAX_BYTES;
  const keep = options.keep ?? LOG_KEEP_ARCHIVES;
  const now = options.now ?? Date.now;
  const dir = dirname(path);
  const name = basename(path);
  let fd = -1;
  let size = 0;
  let day = "";

  const archives = () =>
    readdirSync(dir)
      .filter((f) => f.startsWith(`${name}.`) && f.endsWith(".gz"))
      .sort();
  const compress = (closed: string) => {
    const tmp = `${closed}.gz.tmp`;
    writeFileSync(tmp, Bun.gzipSync(readFileSync(closed)));
    renameSync(tmp, `${closed}.gz`);
    unlinkSync(closed);
  };
  const prune = () => {
    const all = archives();
    for (const old of all.slice(0, Math.max(0, all.length - keep))) unlinkSync(join(dir, old));
  };
  /** Closed files whose compression a crash interrupted. */
  const finishLeftovers = () => {
    const pattern = new RegExp(
      `^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.\\d{8}T\\d{9}Z-\\d{3}$`,
    );
    for (const f of readdirSync(dir)) if (pattern.test(f)) compress(join(dir, f));
  };
  const open = () => {
    fd = openSync(path, "a");
    size = fstatSync(fd).size;
    day = size > 0 ? dayOf(fstatSync(fd).mtimeMs) : dayOf(now());
    if (size > 0 && day > dayOf(now())) day = dayOf(now());
  };
  const rotate = () => {
    closeSync(fd);
    fd = -1;
    const stamp = stampOf(now());
    // Next number after the highest archive of the same instant, so order by name holds
    // even after pruning removed the lower ones.
    const prefix = `${name}.${stamp}-`;
    const used = archives()
      .filter((f) => f.startsWith(prefix))
      .map((f) => Number(f.slice(prefix.length, prefix.length + 3)));
    const n = used.length ? Math.max(...used) + 1 : 0;
    const closed = `${path}.${stamp}-${String(n).padStart(3, "0")}`;
    renameSync(path, closed);
    open();
    compress(closed);
    prune();
  };

  finishLeftovers();
  open();
  if (size > 0 && day !== dayOf(now())) rotate();

  return {
    write(chunk) {
      if (size >= maxBytes || day !== dayOf(now())) rotate();
      let offset = 0;
      while (offset < chunk.length) offset += writeSync(fd, chunk, offset, chunk.length - offset);
      size += chunk.length;
    },
    reopen() {
      const old = fd;
      open();
      closeSync(old);
    },
    close() {
      if (fd >= 0) closeSync(fd);
      fd = -1;
    },
  };
}
