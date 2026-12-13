/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { closeSync, constants, fsyncSync, openSync } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readlink, symlink, utimes } from "node:fs/promises";
import { join } from "node:path";

type Entry = { path: string; mode: number; size: number; at: Date; mt: Date } & (
  | { kind: "file"; dev: number; ino: number }
  | { kind: "dir" }
  | { kind: "link"; target: string }
);

export function syncDirectory(path: string): void {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export async function scanCopy(source: string) {
  const entries: Entry[] = [];
  const errors: string[] = [];
  let bytes = 0;
  const walk = async (path: string) => {
    try {
      const full = join(source, path);
      const s = await lstat(full);
      const fact = { path, mode: s.mode & 0o777, size: s.size, at: s.atime, mt: s.mtime };
      if (s.isDirectory()) {
        entries.push({ ...fact, kind: "dir" });
        for (const child of await readdir(full)) await walk(join(path, child));
      } else if (s.isFile()) {
        bytes += s.size;
        entries.push({ ...fact, kind: "file", dev: s.dev, ino: s.ino });
      } else if (s.isSymbolicLink()) {
        const target = await readlink(full);
        bytes += Buffer.byteLength(target);
        entries.push({ ...fact, kind: "link", target });
      }
    } catch (e) {
      errors.push(`${path || "."}: ${(e as Error).message}`);
    }
  };
  await walk("");
  if (entries[0]?.kind !== "dir") throw new Error(`cannot read Run directory ${source}`);
  return { entries, bytes, errors };
}

async function copyFile(
  from: string,
  to: string,
  entry: Extract<Entry, { kind: "file" }>,
  buffer: Buffer,
) {
  const file = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = await file.stat();
    if (!s.isFile() || s.dev !== entry.dev || s.ino !== entry.ino || s.size !== entry.size)
      throw new Error("the source changed during salvage");
    const out = await open(to, "wx", 0o600);
    try {
      for (let left = entry.size; left > 0; ) {
        const { bytesRead: n } = await file.read(buffer, 0, Math.min(buffer.length, left), null);
        if (n === 0) throw new Error("the source was truncated during salvage");
        for (let pos = 0; pos < n; ) {
          const { bytesWritten: written } = await out.write(buffer, pos, n - pos);
          if (written === 0) throw new Error("could not finish writing the file");
          pos += written;
        }
        left -= n;
      }
      await out.sync();
    } finally {
      await out.close();
    }
  } finally {
    await file.close();
  }
}

export async function copyScanned(
  source: string,
  dest: string,
  scan: Awaited<ReturnType<typeof scanCopy>>,
  space: (bytes: number) => void,
): Promise<void> {
  const errors = [...scan.errors];
  const buffer = Buffer.allocUnsafe(128 * 1024);
  const attempt = async (entry: Entry, action: () => Promise<void>) => {
    try {
      await action();
    } catch (e) {
      errors.push(`${entry.path || "."}: ${(e as Error).message}`);
    }
  };
  for (const entry of scan.entries) {
    const to = join(dest, entry.path);
    await attempt(entry, async () => {
      if (entry.kind === "dir") await mkdir(to, { mode: 0o700 });
      else if (entry.kind === "link") await symlink(entry.target, to);
      else {
        space(entry.size);
        await copyFile(join(source, entry.path), to, entry, buffer);
      }
    });
  }
  for (const entry of scan.entries.toReversed()) {
    if (entry.kind === "link") continue;
    await attempt(entry, async () => {
      const to = join(dest, entry.path);
      await utimes(to, entry.at, entry.mt);
      if (entry.kind === "dir") {
        const dir = await open(
          to,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        try {
          await dir.sync();
        } finally {
          await dir.close();
        }
      }
      await chmod(to, entry.mode);
    });
  }
  if (errors.length > 0)
    throw new Error(
      `incomplete salvage (${errors.length} error(s)): ${errors.slice(0, 4).join("; ")}`,
    );
}
