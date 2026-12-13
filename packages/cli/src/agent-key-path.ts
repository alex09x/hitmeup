/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { dlopen, read as ffiRead, toBuffer } from "bun:ffi";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

const mac =
  process.platform === "darwin"
    ? dlopen("/usr/lib/libSystem.B.dylib", {
        // openat's optional mode is on the stack on Darwin arm64 and in a register on x64.
        openat: {
          args: ["i32", "ptr", "i32", "u32", "u32", "u32", "u32", "u32", "u32"],
          returns: "i32",
        },
        unlinkat: { args: ["i32", "ptr", "i32"], returns: "i32" },
        mkdirat: { args: ["i32", "ptr", "u32"], returns: "i32" },
        renameat: { args: ["i32", "ptr", "i32", "ptr"], returns: "i32" },
        fdopendir: { args: ["i32"], returns: "ptr" },
        closedir: { args: ["ptr"], returns: "i32" },
        readlinkat: { args: ["i32", "ptr", "ptr", "u64"], returns: "i64" },
        __error: { args: [], returns: "ptr" },
      }).symbols
    : undefined;

function darwinReadDir() {
  const dylib = "/usr/lib/libSystem.B.dylib";
  const fn = { args: ["ptr"], returns: "ptr" } as const;
  return process.arch === "x64"
    ? dlopen(dylib, { readdir$INODE64: fn }).symbols.readdir$INODE64
    : dlopen(dylib, { readdir: fn }).symbols.readdir;
}
const readDirent = mac === undefined ? undefined : darwinReadDir();

const openDir = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
export const isMissing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";

function childName(name: string) {
  if (name === "." || name === ".." || basename(name) !== name || name.includes("\0"))
    throw new Error("invalid cleanup entry");
  return Buffer.from(`${name}\0`);
}

function darwinFailure(reason: string): Error {
  const errno = mac?.__error();
  const code = errno == null ? 0 : ffiRead.i32(errno, 0);
  const error = new Error(reason);
  if (code === 2) return Object.assign(error, { code: "ENOENT" });
  if (code === 17) return Object.assign(error, { code: "EEXIST" });
  return Object.assign(error, { code: "EIO" });
}

function openAt(dir: number, name: string, flags: number) {
  const bytes = childName(name);
  if (mac === undefined) return openSync(join("/proc/self/fd", String(dir), name), flags);
  const noInherit = 0x1000000; // Darwin O_CLOEXEC, absent from Node's fs.constants.
  const fd = mac.openat(dir, bytes, flags | constants.O_NOFOLLOW | noInherit, 0, 0, 0, 0, 0, 0);
  if (fd >= 0) return fd;
  throw darwinFailure("cannot open cleanup entry");
}

/** Open every component without following links. macOS supplies these two system aliases. */
function systemPath(path: string): string {
  if (process.platform === "darwin") {
    for (const prefix of ["/var", "/tmp"]) {
      if (path.startsWith(`${prefix}/`) || path === prefix)
        return join(realpathSync(prefix), path.slice(prefix.length));
    }
  }
  return path;
}

export class CleanupDir implements Disposable {
  constructor(
    readonly path: string,
    readonly fd: number,
  ) {}

  static open(path: string): CleanupDir {
    if (!isAbsolute(path) || resolve(path) !== path) throw new Error("invalid cleanup folder");
    const real = systemPath(path);
    let fd = openSync("/", openDir);
    try {
      for (const name of real.slice(1).split("/").filter(Boolean)) {
        const next = openAt(fd, name, openDir);
        closeSync(fd);
        fd = next;
      }
      return new CleanupDir(real, fd);
    } catch (e) {
      closeSync(fd);
      throw e;
    }
  }

  child(name: string): CleanupDir {
    return new CleanupDir(join(this.path, name), openAt(this.fd, name, openDir));
  }

  openFile(name: string, write = false): number {
    return openAt(
      this.fd,
      name,
      (write ? constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  }

  assertCurrent(): void {
    const seen = lstatSync(this.path);
    const pinned = fstatSync(this.fd);
    if (!seen.isDirectory() || seen.ino !== pinned.ino || seen.dev !== pinned.dev)
      throw new Error("cleanup folder was replaced");
  }

  entries() {
    if (mac === undefined) return readdirSync(this.fdPath(), { withFileTypes: true });
    // fdopendir owns its fd. Open "." separately so enumeration starts at offset zero.
    const fd = mac.openat(this.fd, Buffer.from(".\0"), openDir | 0x1000000, 0, 0, 0, 0, 0, 0);
    if (fd < 0) throw darwinFailure("cannot open cleanup directory");
    const stream = mac.fdopendir(fd);
    if (stream === null) {
      closeSync(fd);
      throw darwinFailure("cannot enumerate cleanup directory");
    }
    const entries = [];
    try {
      for (;;) {
        const errno = mac.__error();
        if (errno === null || readDirent === undefined)
          throw new Error("cannot inspect cleanup directory");
        // errno is meaningful for readdir only when reset before the call.
        const error = toBuffer(errno, 0, 4);
        error.writeInt32LE(0);
        const entry = readDirent(stream);
        if (entry === null) {
          if (error.readInt32LE() !== 0) throw darwinFailure("cannot enumerate cleanup directory");
          return entries;
        }
        // Darwin's struct dirent has two uint64s, two uint16s, then d_type and d_name.
        const length = ffiRead.u16(entry, 18);
        const type = ffiRead.u8(entry, 20);
        const name = toBuffer(entry, 21, length).toString();
        if (name === "." || name === "..") continue;
        entries.push({
          name,
          isDirectory: () => type === 4,
          isFile: () => type === 8,
          isSymbolicLink: () => type === 10,
        });
      }
    } finally {
      mac.closedir(stream);
    }
  }

  private fdPath(name = ""): string {
    return join("/proc/self/fd", String(this.fd), name);
  }

  childOrCreate(name: string): CleanupDir {
    const bytes = childName(name);
    try {
      if (mac === undefined) mkdirSync(this.fdPath(name), { mode: 0o700 });
      else if (mac.mkdirat(this.fd, bytes, 0o700) !== 0)
        throw darwinFailure("cannot create cleanup directory");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    return this.child(name);
  }

  linkTarget(name: string): Buffer {
    const bytes = childName(name);
    if (mac === undefined) return readlinkSync(this.fdPath(name), { encoding: "buffer" });
    const buf = Buffer.alloc(4096);
    const size = Number(mac.readlinkat(this.fd, bytes, buf, buf.length));
    if (size < 0) throw darwinFailure("cannot read cleanup symlink");
    if (size === buf.length) throw new Error("cleanup symlink target is too long");
    return buf.subarray(0, size);
  }

  save(name: string, data: string): void {
    const target = childName(name);
    const tmp = `.cleanup-${randomUUID()}`;
    const tmpName = childName(tmp);
    const mode = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
    const fd =
      mac === undefined
        ? openSync(this.fdPath(tmp), mode, 0o600)
        : mac.openat(this.fd, tmpName, mode | 0x1000000, 0o600, 0, 0, 0, 0, 0o600);
    if (fd < 0) throw darwinFailure("cannot create cleanup record");
    let renamed = false;
    try {
      writeFileSync(fd, data);
      fsyncSync(fd);
      if (mac === undefined) renameSync(this.fdPath(tmp), this.fdPath(name));
      else if (mac.renameat(this.fd, tmpName, this.fd, target) !== 0)
        throw darwinFailure("cannot replace cleanup record");
      renamed = true;
      this.sync();
    } finally {
      closeSync(fd);
      if (!renamed) this.remove(tmp);
    }
  }

  remove(name: string, directory = false): void {
    const bytes = childName(name);
    if (mac === undefined) {
      const remove = directory ? rmdirSync : unlinkSync;
      remove(join("/proc/self/fd", String(this.fd), name));
    } else if (mac.unlinkat(this.fd, bytes, directory ? 0x80 : 0) !== 0) {
      // Darwin AT_REMOVEDIR.
      throw darwinFailure("cannot unlink cleanup entry");
    }
    this.sync();
  }

  writable(): void {
    const mode = fstatSync(this.fd).mode & 0o7777;
    if ((mode & 0o200) === 0) fchmodSync(this.fd, mode | 0o200);
  }

  sync(): void {
    fsyncSync(this.fd);
  }

  [Symbol.dispose](): void {
    closeSync(this.fd);
  }
}

/** Dispose of directory entries without opening file contents or following links. */
export async function removeCleanupTree(path: string): Promise<void> {
  const tree = async (dir: CleanupDir) => {
    for (const entry of await dir.entries()) {
      if (entry.isDirectory()) {
        using child = dir.child(entry.name);
        await tree(child);
      }
      dir.remove(entry.name, entry.isDirectory());
    }
  };
  const open = (openDir: () => CleanupDir) => {
    try {
      return openDir();
    } catch (e) {
      if (!isMissing(e)) throw e;
    }
  };
  using parent = open(() => CleanupDir.open(dirname(path)));
  if (parent === undefined) return;
  using root = open(() => parent.child(basename(path)));
  if (root === undefined) {
    parent.sync();
    return;
  }
  await tree(root);
  parent.remove(basename(path), true);
}

export function checkCleanupDir(path: string): void {
  try {
    using dir = CleanupDir.open(path);
    dir.assertCurrent();
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
}

/** A lead's disposable tree needs directory write bits for unlinking, irrespective of file modes. */
export async function unlockCleanupDirs(path: string): Promise<void> {
  const walk = async (dir: CleanupDir) => {
    dir.writable();
    for (const entry of await dir.entries()) {
      if (!entry.isDirectory()) continue;
      using child = dir.child(entry.name);
      await walk(child);
    }
  };
  try {
    using dir = CleanupDir.open(path);
    await walk(dir);
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
}
