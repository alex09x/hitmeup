/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { closeSync, fstatSync, fsyncSync, read, write } from "node:fs";
import { extname, join, relative } from "node:path";
import { promisify } from "node:util";
import { CleanupDir, isMissing } from "./agent-key-path.ts";
import { redactResultText, resultMatches } from "./agent-key-result.ts";

const readAt = promisify(read);
const writeAt = promisify(write);

/** Structured files the Runner reads from an invocation's result folders. */
const RESULTS = new Set([
  "agent-output.jsonl",
  "ask.json",
  "plan-review.json",
  "plan-lead.json",
  "lead-decision.json",
  "rerun.json",
  "question-review.json",
  "shape.json",
  "verdict.json",
]);

/** The backstop reads a file in pieces of this size, so no file is too large for it. */
const CHUNK = 1024 * 1024;
/** The largest file whose content is rewritten with the key masked; a larger one is deleted. */
const REWRITE_MAX = 64 * 1024 * 1024;
const OUTPUTS = new Set([...RESULTS, "report.md", "reply.txt", "stdout.txt", "stderr.txt"]);

async function walkFiles(
  root: string,
  deep: boolean,
  visit: (dir: CleanupDir, name: string, rel: string) => Promise<void>,
  durable: boolean,
  skip?: string,
  metadata?: (dir: CleanupDir, name: string, rel: string, link: boolean) => boolean,
): Promise<string[]> {
  const blocked: string[] = [];
  const walk = async (dir: CleanupDir) => {
    try {
      for (const entry of dir.entries()) {
        const path = join(dir.path, entry.name);
        const rel = relative(openPath, path);
        try {
          if (metadata?.(dir, entry.name, rel, entry.isSymbolicLink())) continue;
          if (entry.name === skip && dir.path === openPath) continue;
          if (entry.isFile()) await visit(dir, entry.name, rel);
          else if (deep && entry.isDirectory()) {
            using child = dir.child(entry.name);
            await walk(child);
          } else if (durable && !entry.isSymbolicLink() && !entry.isDirectory()) {
            blocked.push(path);
          }
        } catch (e) {
          if (!isMissing(e)) blocked.push(path);
        }
      }
      dir.assertCurrent();
      if (durable) dir.sync();
    } catch {
      blocked.push(dir.path);
    }
  };
  let openPath = root;
  try {
    using dir = CleanupDir.open(root);
    openPath = dir.path;
    await walk(dir);
  } catch (e) {
    if (!isMissing(e)) blocked.push(root);
  }
  return blocked.map((path) => relative(openPath, path) || ".");
}

/** Delete key-bearing files from the agent's home, recording findings even if unlink fails. */
export async function scrubHome(home: string, key: string, beforeDelete?: (file: string) => void) {
  const needle = Buffer.from(key);
  const found: string[] = [];
  const blocked = await walkFiles(
    home,
    true,
    async (dir, name, rel) => {
      const links = await holds(dir, name, needle);
      if (links === undefined) return;
      found.push(rel);
      try {
        beforeDelete?.(rel);
      } catch {
        throw new Error("could not persist the agent switch-off");
      }
      if (links !== 1) throw new Error("the key-bearing home file has other links");
      dir.remove(name);
    },
    true,
    undefined,
    (dir, name, _, link) => {
      if (name.includes(key) || (link && dir.linkTarget(name).includes(needle)))
        throw new Error("key found in agent home path or link target");
      return false;
    },
  );
  return { found, blocked };
}

export async function scanFor(home: string, key: string): Promise<string[]> {
  const { found, blocked } = await scrubHome(home, key);
  if (blocked.length > 0) throw new Error("the agent's own folder could not be scrubbed");
  return found;
}

/** Read only up to the size seen when opening the fd, even if the agent appends continuously. */
async function holds(
  dir: CleanupDir,
  name: string,
  needle: Buffer,
  durable = false,
  limit = Infinity,
  decoded = false,
): Promise<number | undefined> {
  const fd = dir.openFile(name);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("not a regular file");
    if (st.size > limit) return;
    if (durable) fsyncSync(fd);
    if (decoded) {
      if (st.size > REWRITE_MAX) throw new Error("structured output is too large to inspect");
      const data = await readStable(fd, st.size);
      const matched = data.includes(needle) || decodedMatch(name, data, needle.toString());
      return matched ? fstatSync(fd).nlink : undefined;
    }
    const buf = Buffer.alloc(CHUNK + needle.length - 1);
    let have = 0;
    for (let at = 0; at < st.size; ) {
      const { bytesRead } = await readAt(fd, buf, have, Math.min(CHUNK, st.size - at), at);
      if (bytesRead === 0) throw new Error("file shortened during scan");
      at += bytesRead;
      have += bytesRead;
      if (buf.subarray(0, have).includes(needle)) return fstatSync(fd).nlink;
      const tail = Math.min(needle.length - 1, have);
      buf.copy(buf, 0, have - tail, have);
      have = tail;
    }
  } finally {
    closeSync(fd);
  }
}

function decodedMatch(name: string, data: Buffer, key: string): boolean {
  const text = data.toString("utf8");
  const lines = name.endsWith(".jsonl") ? text.split("\n") : [text];
  return lines.some((line) => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      // The full object (or this JSONL line) cannot be consumed as JSON.
      return false;
    }
    return resultMatches(value, (word) => word.includes(key));
  });
}

/** Bound the read and detect a concurrent writer extending or shortening the file. */
async function readStable(fd: number, length: number): Promise<Buffer> {
  const data = Buffer.alloc(length + 1);
  let size = 0;
  while (size < data.length) {
    const { bytesRead } = await readAt(fd, data, size, data.length - size, size);
    if (bytesRead === 0) break;
    size += bytesRead;
  }
  if (size !== length) throw new Error("file changed during scan");
  return data.subarray(0, size);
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
    const next = JSON.stringify(
      redactResultText(
        v,
        (word) => word.split(key).join(fill),
        name === "verdict.json" ? "verdict" : "",
      ),
    );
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
async function overwrite(fd: number, before: Buffer, after: Buffer): Promise<void> {
  for (let i = 0; i < before.length; ) {
    if (before[i] === after[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < before.length && before[j] !== after[j]) j++;
    while (i < j) {
      const { bytesWritten } = await writeAt(fd, after, i, j - i, i);
      if (bytesWritten === 0) throw new Error("the masked file could not be written");
      i += bytesWritten;
    }
  }
}

/**
 * Mask the key in the regular file `path` where it lies: the same inode, the
 * same length, only the bytes of the key changed. The file is never replaced, so
 * a writer that holds it open writes into the file that is read.
 */
async function maskInPlace(dir: CleanupDir, name: string, key: string): Promise<void> {
  const fd = dir.openFile(name, true);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > REWRITE_MAX)
      throw new Error("file cannot be masked in place");
    const before = await readStable(fd, st.size);
    if (fstatSync(fd).nlink !== 1) throw new Error("file gained another link before masking");
    const next = masked(name, before, key);
    if (next !== undefined) {
      await overwrite(fd, before, next);
      fsyncSync(fd);
    }
  } finally {
    closeSync(fd);
  }
}

/** Keep the live beat on immediate outputs. The final scan detects leaks in the checkout
 * and other nested files without altering them. A match keeps the Run quarantined. */
export async function maskFiles(dirs: string[], key: string, last = true): Promise<string[]> {
  const needle = Buffer.from(key);
  const blocked: string[] = [];
  for (const root of dirs) {
    const left = await walkFiles(
      root,
      last,
      async (dir, name, rel) => {
        const output = rel === name && OUTPUTS.has(name);
        if (!last && !output) return;
        const decoded = RESULTS.has(name);
        const links = await holds(
          dir,
          name,
          needle,
          last && output,
          last ? Infinity : REWRITE_MAX,
          decoded,
        );
        if (links === undefined && (!last || !name.includes(key))) return;
        if (!output) throw new Error("key found outside the invocation outputs");
        if (links !== undefined && links !== 1)
          throw new Error("key-bearing output has other links");
        if (!last || !name.includes(key)) {
          try {
            await maskInPlace(dir, name, key);
            if (!last || (await holds(dir, name, needle, true, Infinity, decoded)) === undefined)
              return;
          } catch {
            // Only explicit output entries may be removed.
          }
        }
        if (last) dir.remove(name);
      },
      last,
      dirs.includes(join(root, "agent")) ? "agent" : undefined,
      last
        ? (dir, name, rel, link) => {
            const output = rel === name && OUTPUTS.has(name);
            if (name.includes(key) && !output)
              throw new Error("key found in a path outside the invocation outputs");
            if (!link) return false;
            if (name.includes(key) || dir.linkTarget(name).includes(needle)) {
              if (!output) throw new Error("key found in a symlink outside the invocation outputs");
              dir.remove(name);
            }
            return true;
          }
        : undefined,
    );
    blocked.push(...left);
  }
  return blocked;
}
