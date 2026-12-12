/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// What is done about a key in files: the backstop scan of the agent's own
// folder (a file with the key is deleted), and the masking of the key in the
// text files the agent writes for the Run (its report). Masking never touches
// the shape of a structured file: in a JSON file only the strings of the
// free-text fields are masked, so a short key cannot break its field names
// or its fixed words (a verdict the Runner reads stays valid).

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  writeSync,
} from "node:fs";
import { extname, join, relative } from "node:path";

/** The backstop reads a file in pieces of this size, so no file is too large for it. */
const CHUNK = 1024 * 1024;
/** The largest file whose content is rewritten with the key masked; a larger one is deleted. */
const REWRITE_MAX = 64 * 1024 * 1024;
/** The fields of a structured file that hold free text written for a reader (a reason, a finding). */
const FREE_TEXT = new Set([
  "reason",
  "text",
  "tail",
  "summary",
  "note",
  "message",
  "report",
  "why",
  "detail",
  "description",
  "title",
]);

/** Delete every file under `home` that holds `key` (links are not followed); their paths in it. */
export function scanFor(home: string, key: string): string[] {
  const needle = Buffer.from(key);
  const found: string[] = [];
  const walk = (dir: string) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(path);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(path);
      else if (st.isFile() && holds(path, needle)) {
        rmSync(path, { force: true });
        found.push(relative(home, path));
      }
    }
  };
  walk(home);
  return found;
}

/** Whether the regular file `path` holds `needle`, read in bounded pieces that overlap. */
export function holds(path: string, needle: Buffer): boolean {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return false;
  }
  try {
    const keep = needle.length - 1;
    const buf = Buffer.alloc(CHUNK + keep);
    let have = 0;
    for (;;) {
      const got = readSync(fd, buf, have, CHUNK, null);
      if (got === 0) return false;
      have += got;
      if (buf.subarray(0, have).includes(needle)) return true;
      // The last bytes may begin the key: they head the next piece.
      const tail = Math.min(keep, have);
      buf.copy(buf, 0, have - tail, have);
      have = tail;
    }
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

/** `value` with the key replaced by `fill` in the strings of its free-text fields only. */
function maskFields(value: unknown, key: string, fill: string, free: boolean): unknown {
  if (typeof value === "string") return free ? value.split(key).join(fill) : value;
  if (Array.isArray(value)) return value.map((v) => maskFields(v, key, fill, free));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = maskFields(v, key, fill, FREE_TEXT.has(k));
    }
    return out;
  }
  return value;
}

/**
 * The content of file `name` with `key` masked the way its kind allows, in
 * exactly as many bytes as it had; undefined when nothing is to be masked (a
 * structured file whose key is only in fields that are not free text). The
 * length is kept so that the file can be changed where it lies: a writer that
 * still holds it open keeps its inode and its offsets, and what it writes next
 * is in the file the Runner reads. Text: each occurrence of the key becomes as
 * many `*`. JSON: only the free-text strings are masked, the value is written
 * compactly and padded with spaces to its old length; throws when it would be longer.
 */
function masked(name: string, data: Buffer, key: string): Buffer | undefined {
  const ext = extname(name).toLowerCase();
  if (ext !== ".json" && ext !== ".jsonl") {
    const needle = Buffer.from(key);
    let at = data.indexOf(needle);
    if (at < 0) return undefined;
    const out = Buffer.from(data);
    for (; at >= 0; at = out.indexOf(needle, at + needle.length)) {
      out.fill(0x2a, at, at + needle.length);
    }
    return out;
  }
  const fill = "*".repeat(key.length);
  const text = data.toString("utf8");
  let changed = false;
  const out = (ext === ".jsonl" ? text.split("\n") : [text]).map((l) => {
    if (l.trim() === "") return l;
    const v = JSON.parse(l);
    const next = JSON.stringify(maskFields(v, key, fill, false));
    if (next === JSON.stringify(v)) return l;
    changed = true;
    const pad = Buffer.byteLength(l) - Buffer.byteLength(next);
    if (pad < 0) throw new Error("the masked text is longer than the file");
    return next + " ".repeat(pad);
  });
  if (!changed) return undefined;
  const result = Buffer.from(out.join("\n"));
  if (result.length !== data.length) throw new Error("the masked file changed its length");
  return result;
}

/** Write into `fd` the stretches where `after` differs from `before` (same length), nothing else. */
function overwrite(fd: number, before: Buffer, after: Buffer): void {
  for (let i = 0; i < before.length; ) {
    if (before[i] === after[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < before.length && before[j] !== after[j]) j++;
    writeSync(fd, after, i, j - i, i);
    i = j;
  }
}

/**
 * Mask the key in the regular file `path` where it lies: the same inode, the
 * same length, only the bytes of the key changed. The file is never replaced, so
 * a writer that holds it open writes into the file that is read.
 */
function maskInPlace(path: string, name: string, key: string): void {
  const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("not a regular file");
    const data = readFileSync(fd);
    const next = masked(name, data, key);
    if (next !== undefined) overwrite(fd, data, next);
  } finally {
    closeSync(fd);
  }
}

/**
 * Mask `key` in the regular files directly inside each of `dirs` (the Run's own
 * folders: the agent's report and the files it writes), so that no file of the
 * Run keeps what the agent wrote as the key. Each file is masked where it lies
 * (the same inode and length, see `masked`), never replaced by another file,
 * because the agent may still hold it open. Text is masked as it is; a JSON
 * file only in its free-text fields. A file that cannot be masked (too large,
 * not readable as its kind, not writable) is deleted; the paths of those that
 * hold the key still are returned. While the agent runs (`last` false) a file
 * that cannot be masked is left for the pass after it.
 */
export function maskFiles(dirs: string[], key: string, last = true): string[] {
  const needle = Buffer.from(key);
  const left: string[] = [];
  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const path = join(dir, name);
      try {
        const st = lstatSync(path);
        if (!st.isFile() || !holds(path, needle)) continue;
        if (st.size <= REWRITE_MAX) {
          try {
            // A structured file with the key only outside its free text stays as it is.
            maskInPlace(path, name, key);
            continue;
          } catch {
            // A file the agent is still writing may not be whole yet: the last pass decides.
            if (!last) continue;
            // Not what its kind says, or not writable: removed below.
          }
        }
        rmSync(path, { force: true });
      } catch {
        left.push(join(relative(dir, path)));
      }
    }
  }
  return left;
}
