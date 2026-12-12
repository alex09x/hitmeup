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
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { extname, join, relative } from "node:path";
import { MASK } from "@hitmeup/proto";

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

/** `value` with the key masked in the strings of its free-text fields only. */
function maskFields(value: unknown, key: string, free: boolean): unknown {
  if (typeof value === "string") return free ? value.split(key).join(MASK) : value;
  if (Array.isArray(value)) return value.map((v) => maskFields(v, key, free));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = maskFields(v, key, FREE_TEXT.has(k));
    return out;
  }
  return value;
}

/**
 * The content of a file `name` with `key` masked the way its kind allows, or
 * undefined when that leaves the file as it is (a structured file whose key is
 * only in fields that are not free text: nothing to mask there).
 */
function masked(name: string, text: string, key: string): string | undefined {
  const ext = extname(name).toLowerCase();
  const lines = ext === ".jsonl" ? text.split("\n") : [text];
  if (ext !== ".json" && ext !== ".jsonl") return text.split(key).join(MASK);
  let changed = false;
  const out = lines.map((l) => {
    if (l.trim() === "") return l;
    const v = JSON.parse(l);
    const next = JSON.stringify(maskFields(v, key, false));
    if (next === JSON.stringify(v)) return l;
    changed = true;
    return next;
  });
  return changed ? out.join("\n") : undefined;
}

/** Replace the file at `path` whole: written aside and renamed, so no crash leaves half of it. */
function replaceWhole(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.masking`;
  try {
    writeFileSync(tmp, text, { mode: 0o600, flag: "w" });
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * Mask `key` in the regular files directly inside each of `dirs` (the Run's own
 * folders: the agent's report and the files it writes), so that no file of the
 * Run keeps what the agent wrote as the key. Text is masked as it is; a JSON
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
            const text = masked(name, readFileSync(path, "utf8"), key);
            // A structured file with the key only outside its free text stays as it is.
            if (text !== undefined) replaceWhole(path, text);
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
