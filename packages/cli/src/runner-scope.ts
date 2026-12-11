/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A scope folder a Run discards while it still runs (agent/, check-N/,
// fmt-fix/, plan-review/, rerun copies and the like). It is ended the way the
// Run's own folder is at its end: the end-of-run command once per copy in it
// (the scope itself counts as one when it holds a `.git` entry), through the
// Run's ledger (so the final cleanup does not call it again for that copy),
// then the folder goes. A link from it into the rest of the Run folder is only
// unlinked: what it leads to is ended there, not taken from under a scope
// that is still in use or kept.
//
// A scan error keeps the folder with all that is in it. The kept folders are
// listed in an index file of the Run, so no job of that Run (a reclaimed
// coordinator job is a new one) makes that scope again over it; it is left to
// kept-Run recovery. A scope name is never made again over a folder whose
// copies were ended or are still there: the copy made then would have a real
// path the ledger already holds, and would never get the command. It gets a
// name of its own instead (`check-0-2`), and the old folder is left to the
// Run's final cleanup.

import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { findCopies } from "./runner-copies.ts";
import type { EndCommandOptions } from "./runner-end-command.ts";
import { appendLine, endAndRemove, openLedger } from "./runner-end-ledger.ts";
import { indexPath, runsRoot } from "./runner-place.ts";

/** What ending a scope of one Run needs. */
export type ScopeRun = {
  /** The Runner's state folder. */
  state: string;
  /** The Run's id. */
  id: string;
  /** The Run folder, which holds the scopes. */
  folder: string;
  /** The end-of-run setting and the Run log. */
  end: EndCommandOptions;
  /** Scope folders kept after a scan error (absolute paths); a cache of the index file. */
  kept: Set<string>;
};

/** The Run log of `run`, which never throws. */
const sayOf =
  (run: ScopeRun) =>
  (line: string): void => {
    try {
      (run.end.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(line);
    } catch {
      // A log that fails is no fault of the Run.
    }
  };

/** Whether `a` is `b`, or lies inside it, or holds it. */
const overlaps = (a: string, b: string): boolean =>
  a === b || a.startsWith(b + sep) || b.startsWith(a + sep);

const keptFile = (run: ScopeRun) => indexPath(run.state, run.id, "kept-scopes");
const ledgerFile = (run: ScopeRun) => indexPath(run.state, run.id, "ended");

/** The scope folders of `run` kept after a scan error, by any job of the Run. */
function keptOf(run: ScopeRun): string[] {
  try {
    for (const l of readFileSync(keptFile(run), "utf8").split("\n")) if (l !== "") run.kept.add(l);
  } catch {
    // None listed yet.
  }
  return [...run.kept];
}

/** Remember `dir` as kept, for this job and every later one of the Run. */
function keep(run: ScopeRun, dir: string): void {
  const at = resolve(dir);
  if (keptOf(run).includes(at)) return;
  run.kept.add(at);
  try {
    appendLine(keptFile(run), at);
  } catch (e) {
    sayOf(run)(`kept scope ${at} not listed: ${(e as Error).message}`);
  }
}

/** Whether something is on disk at `path` (a link counts). */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** The real path `path` would have: its folder's real path and its name. */
function realOf(path: string): string {
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch {
    return path;
  }
}

/**
 * End the copies in the scope folder `dir` of `run`, then remove it. Whether it
 * was removed: after a scan error (logged as `end-of-run scan failed for PATH:
 * REASON`) it is kept as it is and listed, so it is not made again. Given the
 * Run folder itself, it is ended as the final cleanup ends it.
 */
export async function endScope(dir: string, run: ScopeRun, prepare?: () => void): Promise<boolean> {
  const at = resolve(dir);
  // Already kept: left to kept-Run recovery, not scanned and logged again.
  if (keptOf(run).includes(at)) return false;
  const whole = at === resolve(run.folder);
  const ended = await endAndRemove(
    at,
    runsRoot(run.state),
    ledgerFile(run),
    { setting: run.end.setting, log: sayOf(run) },
    // A kept scope may be a link to a folder elsewhere in the runs root: its
    // real folder is spared too, so no link from this scope takes what it holds.
    whole ? { prepare } : { self: true, spare: [run.folder, ...keptOf(run)], prepare },
  );
  if (ended.kept) keep(run, at);
  return !ended.kept;
}

/**
 * The fresh start of the Run folder: the copies the old folder holds are
 * ended through the helper (the command once per copy, by the Run's ledger),
 * the folder is removed, and only then are the ledger and the list of kept
 * scopes cleared, so the new copies of this Run id get the command again. A
 * folder that a scan error kept (now or by an earlier job), or one that holds
 * a kept scope, is left as it is with its ledger: the reason is logged and the
 * start fails, so nothing is made over it; forget() or the sweep retries it.
 */
export async function restartRun(run: ScopeRun, prepare?: () => void): Promise<void> {
  const folder = resolve(run.folder);
  const refuse = (why: string): never => {
    const text = `the Run folder ${folder} not made again: ${why}`;
    sayOf(run)(text);
    throw new Error(text);
  };
  const inside = keptOf(run).find((k) => overlaps(folder, k));
  if (inside !== undefined) refuse(`${inside} was kept after an end-of-run scan error`);
  if (!(await endScope(folder, run, prepare))) refuse("it was kept after an end-of-run scan error");
  if (present(folder)) refuse("it could not be removed");
  rmSync(ledgerFile(run), { force: true });
  rmSync(keptFile(run), { force: true });
  run.kept.clear();
}

/**
 * A fresh scope folder `name` in the Run folder, made and returned. Over a
 * kept folder, or one that holds or lies in it, nothing is made: the reason is
 * logged and the step fails. A folder left from earlier whose scan fails is
 * ended as an early discard ends it (the command runs, through the ledger, for
 * every copy found; the scan errors are logged), then kept the same way. A
 * name whose folder holds copies, or whose copies the ledger holds, gets a new
 * name.
 */
export async function freshScope(name: string, run: ScopeRun): Promise<string> {
  const say = sayOf(run);
  const refuse = (kept: string): never => {
    const why = `scope ${name} not made again: ${kept} was kept after an end-of-run scan error`;
    say(why);
    throw new Error(why);
  };
  const kept = keptOf(run);
  const hit = (dir: string) => kept.find((k) => overlaps(dir, k));
  const at = resolve(join(run.folder, name));
  const k = hit(at);
  if (k !== undefined) refuse(k);
  let scan = findCopies(at, { self: true });
  if (scan.errors.length > 0) {
    // The copies it shows get the command before the step fails; the folder
    // and all in it stay, listed as kept.
    if (!(await endScope(at, run))) refuse(at);
    // Read whole this time, ended and removed: the name is free again.
    scan = findCopies(at, { self: true });
  }
  let ended: string[];
  try {
    ended = openLedger(ledgerFile(run)).paths();
  } catch (e) {
    const why = `scope ${name} not made: the end-of-run ledger cannot be read: ${(e as Error).message}`;
    say(why);
    throw new Error(why);
  }
  const used = (dir: string) => {
    const real = realOf(dir);
    return ended.some((p) => p === real || p.startsWith(real + sep));
  };
  let dir = at;
  if (scan.copies.length > 0 || used(at)) {
    for (let n = 2; ; n++) {
      dir = `${at}-${n}`;
      if (hit(dir) === undefined && !present(dir) && !used(dir)) break;
    }
  } else {
    // Nothing in it needs the end-of-run command (a prompt folder and the like).
    rmSync(at, { recursive: true, force: true });
  }
  mkdirSync(dir, { recursive: true });
  return dir;
}
