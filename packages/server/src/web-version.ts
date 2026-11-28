/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The version of the web files (hitmeup-server routes/work_web/version.rs):
// a hash of the names and contents of every public compiled file and of the
// page shell. The same files give the same version, also after a restart; a
// changed, added or removed file gives another. Every answer of API v1 names
// it (`hmu-web-version`), so an open page sees that it is old.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** The answer header with the version of the web files. */
export const WEB_VERSION_HEADER = "hmu-web-version";

/** The name of the page shell. */
const SHELL = "index.html";

/** A file written this recently is read again even when its size and times look unchanged. */
const SETTLED_MS = 2000;

/** The content type of a file the server gives from the web directory, if it gives it. */
export function publicType(file: string): string | null {
  const dot = file.lastIndexOf(".");
  if (dot < 0) return null;
  const name = file.slice(0, dot);
  if (name === "" || !/^[A-Za-z0-9_-]+$/.test(name)) return null;
  switch (file.slice(dot + 1)) {
    case "mjs":
      return "text/javascript";
    case "css":
      return "text/css; charset=utf-8";
    case "ttf":
      return "font/ttf";
    case "svg":
      return "image/svg+xml";
    case "txt":
      return file === "Geist-OFL.txt" ? "text/plain; charset=utf-8" : null;
    default:
      return null;
  }
}

/** Whether `name` is part of the version: the shell or a file the server gives. */
const counted = (name: string) => name === SHELL || publicType(name) !== null;

const fileHash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();

/** The version of `files`, given sorted by name with the hash of each. */
function digest(files: readonly (readonly [string, Uint8Array])[]): string {
  const h = createHash("sha256");
  for (const [name, content] of files) {
    const n = Buffer.from(name, "utf8");
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(n.length));
    h.update(len).update(n).update(content);
  }
  return h.digest().subarray(0, 16).toString("base64url");
}

/** The version of `files` (sorted by name), with the shell taken as `shell` when given. */
export function versionOf(
  files: readonly (readonly [string, Uint8Array])[],
  shell: Uint8Array | null,
): string {
  const all = files.filter(([name]) => shell === null || name !== SHELL);
  if (shell !== null) all.push([SHELL, fileHash(shell)]);
  // The names are unique: the shell given replaced the one scanned.
  all.sort(([a], [b]) => (a < b ? -1 : 1));
  return digest(all);
}

/** What is known of one file without reading it. */
interface Seen {
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
}

/** What each directory held when it was last read: the hash of each settled file, and its last version. */
const known = new Map<string, { files: Map<string, [Seen, Uint8Array]>; version: string | null }>();

const same = (a: Seen, b: Seen) =>
  a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.ino === b.ino;

/** The name and content hash of every counted file `dir` holds now, sorted by name. */
function scan(dir: string): [string, Uint8Array][] {
  const before = known.get(dir)?.files ?? new Map<string, [Seen, Uint8Array]>();
  const keep = new Map<string, [Seen, Uint8Array]>();
  const files: [string, Uint8Array][] = [];
  const now = Date.now();
  for (const name of readdirSync(dir).filter(counted).sort()) {
    let seen: Seen;
    try {
      // A file may go away while the web build replaces it.
      const s = lstatSync(join(dir, name));
      if (!s.isFile()) continue;
      seen = { size: s.size, mtimeMs: s.mtimeMs, ctimeMs: s.ctimeMs, ino: s.ino };
    } catch {
      continue;
    }
    const settled = now - seen.mtimeMs >= SETTLED_MS;
    const was = before.get(name);
    if (settled && was !== undefined && same(was[0], seen)) {
      files.push([name, was[1]]);
      keep.set(name, was);
      continue;
    }
    let hash: Uint8Array;
    try {
      hash = fileHash(readFileSync(join(dir, name)));
    } catch (e) {
      if ((e as { code?: string }).code === "ENOENT") continue;
      throw e;
    }
    files.push([name, hash]);
    if (settled) keep.set(name, [seen, hash]);
  }
  known.set(dir, { files: keep, version: known.get(dir)?.version ?? null });
  return files;
}

/**
 * The version of the web asset directory as it is now, or the last known one
 * while it cannot be read. A directory never read gives the version of no
 * files: no page was started from it.
 */
export function ofDirectory(dir: string): string {
  try {
    const version = versionOf(scan(dir), null);
    const k = known.get(dir);
    if (k !== undefined) k.version = version;
    return version;
  } catch (e) {
    const last = known.get(dir)?.version;
    if (last !== null && last !== undefined) return last;
    console.warn(
      "the web asset directory could not be read:",
      e instanceof Error ? e.message : String(e),
    );
    return versionOf([], null);
  }
}

/** The built web files of packages/web, given when the config names no web asset directory. */
export const BUILT_IN = resolve(import.meta.dir, "../../web/dist/work");

/** The directory the web files come from: the configured one, or the built-in one when it was built. */
export function webDir(webAssets: string | null): string | null {
  if (webAssets !== null) return webAssets;
  return existsSync(join(BUILT_IN, SHELL)) ? BUILT_IN : null;
}

/** The version of `dir` with the shell taken as `shell`: the version of the very page bytes given. */
export const ofDirectoryWithShell = (dir: string, shell: Uint8Array) => versionOf(scan(dir), shell);

/** The version of the web files this server gives now: of its web directory, or of no files. */
export const webVersion = (webAssets: string | null) => {
  const dir = webDir(webAssets);
  return dir === null ? versionOf([], null) : ofDirectory(dir);
};
