/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The per-Run ledger of the end-of-run command and the one step that ends and
// removes a folder with it. The ledger is a file under the Runner's index
// folder; it holds, per real path of a copy, `begin PATH` (appended and
// flushed before the command starts) and `done PATH` (after its outcome line
// is logged). A path with `done` is never passed to the command again; a path
// with `begin` and no `done` means the worker stopped while the command ran:
// if the copy is gone the call completed its effect and is not repeated, if
// it is still on disk the call is made once more.
//
// A ledger that cannot be read or flushed stops the copy: the command is not
// run without its `begin` on the disk, a path is not marked `done` unless the
// line is, and the folder is kept.
//
// Residual limit, which no design can remove for a command that is not
// transactional: when the command finishes but leaves the copy in place, and
// the worker stops before `done` is written, the recovery calls it once more
// for that path. That is one extra call, not a loop.

import {
  closeSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  truncateSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { findCopies } from "./runner-copies.ts";
import { type EndCommandOptions, runEndCommands } from "./runner-end-command.ts";
import { removeRun } from "./runner-remove.ts";

/** The ledger of one Run, as the file holds it. */
export type Ledger = {
  /** Whether the call for `path` completed (a `done` line). */
  done: (path: string) => boolean;
  /** Whether a call for `path` started (a `begin` line). */
  begun: (path: string) => boolean;
  /** Every path the ledger holds, begun or done. */
  paths: () => string[];
  /** Paths with `begin` and no `done`, in the order they began. */
  pending: () => string[];
  /** Append `begin PATH`, flushed. Throws when the line is not on the disk. */
  begin: (path: string) => void;
  /** Append `done PATH`, flushed. Throws when the line is not on the disk. */
  finish: (path: string) => void;
};

/** The text of an error, for a log line. */
const reasonOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * What the ledger file holds: path to whether it is done. A missing file is an
 * empty ledger; a file that cannot be read throws. The text after the last
 * line break is a torn write (the worker stopped inside it): it is cut off the
 * file, so the next line is appended to a whole line and is not glued to it.
 */
function readEntries(file: string): Map<string, boolean> {
  const entries = new Map<string, boolean>();
  let buf: Buffer;
  try {
    buf = readFileSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return entries;
    throw e;
  }
  const whole = buf.lastIndexOf(0x0a) + 1;
  if (whole < buf.length) truncateSync(file, whole);
  const lines = buf.subarray(0, whole).toString("utf8").split("\n");
  lines.pop();
  for (const l of lines) {
    if (l.startsWith("begin ")) {
      const path = l.slice(6);
      if (!entries.has(path)) entries.set(path, false);
    } else if (l.startsWith("done ")) {
      entries.set(l.slice(5), true);
    }
  }
  return entries;
}

/** The write call of the ledger: bytes of `data` from `offset`, the count written. */
export type Put = (fd: number, data: Buffer, offset: number) => number;

/**
 * Append one line and flush it to the disk. The line counts as written only
 * when every byte is: a short write is continued, and a write that makes no
 * progress, throws or cannot be flushed throws. The file is then cut back to
 * its length before the line, so no partial entry is left for the next line
 * to be glued to (a cut that fails is left to `readEntries`, which drops an
 * unfinished last line on the next open).
 */
export function appendLine(file: string, line: string, put: Put = writeSync): void {
  mkdirSync(dirname(file), { recursive: true });
  const fd = openSync(file, "a");
  try {
    const before = fstatSync(fd).size;
    try {
      const data = Buffer.from(`${line}\n`);
      let at = 0;
      while (at < data.length) {
        const n = put(fd, data, at);
        if (!(n > 0)) throw new Error("ledger write made no progress");
        at += n;
      }
      fsyncSync(fd);
    } catch (e) {
      try {
        ftruncateSync(fd, before);
      } catch {
        // Left as it is: the next open drops an unfinished last line.
      }
      throw e;
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Open the ledger in `file`: what an earlier worker wrote is seen. Throws when
 * the file cannot be read; the caller then calls nothing.
 */
export function openLedger(file: string, put?: Put): Ledger {
  const entries = readEntries(file);
  return {
    done: (path) => entries.get(path) === true,
    begun: (path) => entries.has(path),
    paths: () => [...entries.keys()],
    pending: () => [...entries].filter(([, done]) => !done).map(([path]) => path),
    begin: (path) => {
      appendLine(file, `begin ${path}`, put);
      if (!entries.has(path)) entries.set(path, false);
    },
    finish: (path) => {
      appendLine(file, `done ${path}`, put);
      entries.set(path, true);
    },
  };
}

/** Whether something is still on disk at `path` (a link counts as there). */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** How `endAndRemove` treats a scope folder discarded while its Run runs. */
export type ScopeOptions = {
  /** The folder itself is a copy when it holds a `.git` entry or is named `tree`. */
  self?: boolean;
  /** Real folders a link target must not be, lie in or hold: they are only unlinked. */
  spare?: string[];
  /**
   * Run once after a scan without errors, before any command: it changes the
   * folder (for example makes it writable). A scan error skips it, so a kept
   * folder is left as it is; a failure is logged and keeps the folder.
   */
  prepare?: (() => void) | undefined;
  /** Recheck whether the folder can still be removed after the end commands. */
  canRemove?: () => boolean;
};

/** What `endAndRemove` did. */
export type Ended = {
  /** The folder was not removed: a scan error left a partial view, or the ledger could not be kept. */
  kept: boolean;
};

/**
 * The end of one copy: at most one completed call per real path, through the
 * ledger. Returns false (the reason is logged) when the ledger could not be
 * written; the command is not run then, or its `done` is not recorded.
 */
async function endCopy(
  path: string,
  ledger: Ledger,
  end: EndCommandOptions,
  say: (line: string) => void,
): Promise<boolean> {
  if (ledger.done(path)) return true;
  const interrupted = ledger.begun(path);
  try {
    if (interrupted && !present(path)) {
      // The call had its effect: the copy is gone. It is not made again. The
      // line is logged before `done`, so a stop between the two logs it again
      // rather than never.
      say(`end-of-run command for ${path} not repeated: copy already gone after interruption`);
      ledger.finish(path);
      return true;
    }
    if (!interrupted) ledger.begin(path);
  } catch (e) {
    say(`end-of-run ledger failed for ${path}: ${reasonOf(e)}`);
    return false;
  }
  await runEndCommands(path, {
    setting: end.setting,
    log: interrupted ? (l) => say(`${l} (retried after interruption)`) : say,
  });
  try {
    ledger.finish(path);
  } catch (e) {
    say(`end-of-run ledger failed for ${path}: ${reasonOf(e)}`);
    return false;
  }
  return true;
}

/**
 * End the copies under the Run folder `dir`, then remove the folder whole.
 * `root` holds the Run folders; `ledgerFile` is the Run's ledger. Without an
 * end command nothing is called and no ledger is written, but the scan still
 * runs: a folder that cannot be read keeps the Run. With a scan error the
 * command is still called for every copy found, nothing is removed and the
 * result says the folder was kept. A ledger that cannot be read or written
 * keeps the folder too, and no command runs for a copy without its `begin`.
 * `scope` is set for a scope folder ended while its Run still runs.
 */
export async function endAndRemove(
  dir: string,
  root: string,
  ledgerFile: string,
  end: EndCommandOptions = {},
  scope: ScopeOptions = {},
): Promise<Ended> {
  const say = (line: string) => {
    try {
      (end.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(line);
    } catch {
      // A log that fails is no fault of the Run.
    }
  };
  const found = findCopies(dir, { self: scope.self === true });
  let ledgerOk = true;
  if (found.errors.length === 0 && scope.prepare !== undefined) {
    try {
      scope.prepare();
    } catch (e) {
      say(`end-of-run prepare failed for ${dir}: ${reasonOf(e)}`);
      ledgerOk = false;
    }
  }
  if (end.setting !== undefined) {
    let ledger: Ledger | undefined;
    try {
      ledger = openLedger(ledgerFile);
    } catch (e) {
      say(`end-of-run ledger failed for ${ledgerFile}: ${reasonOf(e)}`);
      ledgerOk = false;
    }
    if (ledger !== undefined) {
      // Paths an earlier worker began and left (the folder may be gone with
      // them, then the scan does not see them) follow the copies found.
      const left = ledger.pending().filter((p) => !found.copies.includes(p));
      for (const path of [...found.copies, ...left]) {
        // A failed write may have damaged the file: no further path is
        // begun on it.
        if (!(await endCopy(path, ledger, end, say))) {
          ledgerOk = false;
          break;
        }
      }
    }
  }
  for (const e of found.errors) say(`end-of-run scan failed for ${e.path}: ${e.reason}`);
  // A partial view, or a ledger that is not kept, deletes nothing.
  if (found.errors.length > 0 || !ledgerOk || scope.canRemove?.() === false) return { kept: true };
  // What a program left there that cannot be removed is no fault of the
  // settled Run.
  removeRun(dir, root, scope.spare);
  return { kept: false };
}
