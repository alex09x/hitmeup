/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A build Run takes the carry-over of its Ticket from the salvage folder,
// once. With the same start commit and a folder that matches its resume
// record, a copy of the saved folder becomes the Run's folder and the agent
// continues there (the continue prompt names the report file and the saved
// files); the saved folder stays in the salvage folder, so a Run that fails or
// is interrupted does not take the work with it, and only the same Run asking
// again gets it back. With
// a moved base, an unreadable record or a manifest that does not match, the
// Run starts from a fresh checkout and gets a `carried` folder: the saved
// files and a patch of the saved changes, whose path the prompt names. A
// carry-over whose Ticket already got a delivery from another Run stays in the
// salvage folder with a note.

import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { type CarryKind, subjectOf, ticketOf } from "./carry-kind.ts";
import { at } from "./json.ts";
import { str } from "./runner-place.ts";
import {
  addNote,
  carryOverFor,
  FOLDER,
  markUsed,
  release,
  type Salvaged,
  saveNote,
  takenBy,
} from "./salvage.ts";
import { writtenFiles } from "./saved-files.ts";
import {
  changedPaths,
  checkManifest,
  emptyTree,
  hasCommit,
  RESUME_FILE,
  type ResumeRecord,
  readResume,
  savedPatch,
} from "./saved-work.ts";

/** The checkout and the report file of a build Run, relative to its folder. */
export const BUILD_TREE = "agent/tree";
export const BUILD_REPORT = "agent/report.md";
/** The carried folder of a Run, in its agent folder, and what it holds. */
export const CARRIED = "carried";
export const CARRIED_FILES = "files";
export const CARRIED_PATCH = "saved.patch";
/** The most saved files a prompt names one by one. */
const LISTED = 200;

/** How a build Run uses the carry-over it took. */
export type Carry =
  | { mode: "reuse"; entry: Salvaged; record: ResumeRecord; skipAgent: boolean }
  | { mode: "carried"; entry: Salvaged; why: string };

export { ticketOf };

/** The Run whose delivery a hand-off starts from, or null. */
export const previousRun = (h: unknown) => str(at(h, "previous"), "run") || null;

/** A build Run's saved folder: its checkout. */
export const BUILD_KIND: CarryKind = {
  foreign: (r) =>
    r.tree !== BUILD_TREE ? "its resume record names no checkout of a build Run" : undefined,
  done: (folder, r) => agentDone(folder, r),
};

/**
 * The carry-over of the subject of hand-off `h` (Run `runId` starting from
 * `start`) in salvage folder `root`, taken: marked used before anything is
 * done with it. Undefined when there is none, or when the Ticket already has
 * a delivery from another Run (the carry-over stays, with a note).
 */
export async function takeCarry(
  root: string,
  h: unknown,
  runId: string,
  start: string,
  /** Why the saved folder cannot be this Run's folder though its record fits (a reason), or undefined. */
  blocked?: () => Promise<string | undefined>,
  kind: CarryKind = BUILD_KIND,
): Promise<Carry | undefined> {
  const purpose = str(h, "run", "purpose") || "build";
  const ticket = subjectOf(h);
  // The same Run asking again (it was interrupted) gets its own entry back first; no other Run does.
  const entry = takenBy(root, purpose, ticket, runId) ?? carryOverFor(root, purpose, ticket);
  if (entry?.note === undefined) return undefined;
  const again = entry.note.used_by === runId;
  if (!again) {
    const prev = previousRun(h);
    if (prev !== null && prev !== entry.note.previous_run) {
      entry.note.superseded_by = prev;
      saveNote(entry.dir, entry.note);
      addNote(
        entry,
        `not taken by Run ${runId}: the Ticket already has a delivery from Run ${prev}; the saved work stays here`,
      );
      return undefined;
    }
    markUsed(entry, runId);
  }
  const saved = join(entry.dir, FOLDER);
  const read = readResume(saved);
  let why: string | undefined;
  if (read.kind === "missing") why = "the saved folder has no resume record";
  else if (read.kind === "unreadable") why = `its resume record is unreadable (${read.why})`;
  else if (read.kind === "unknown-format")
    why = `its resume record has an unknown format (${JSON.stringify(read.format)})`;
  else if (kind.foreign(read.record) !== undefined) why = kind.foreign(read.record);
  else if (read.record.start_commit !== start)
    why = `the base moved: it started from ${read.record.start_commit}, this Run starts from ${start}`;
  else why = (await checkManifest(saved, read.record)) ?? (await blocked?.());
  const verb = again ? "taken again by" : "taken by";
  if (why === undefined && read.kind === "readable") {
    const r = read.record;
    const skipAgent = kind.done(saved, r);
    addNote(
      entry,
      `${verb} Run ${runId}: a copy of its folder continues as the Run's folder; the saved folder stays here`,
    );
    return { mode: "reuse", entry, record: r, skipAgent };
  }
  const text = why ?? "the saved folder cannot be trusted";
  addNote(entry, `${verb} Run ${runId}: a fresh checkout gets the saved work (${text})`);
  return { mode: "carried", entry, why: text };
}

/**
 * Whether the agent of the saved Run `record` (its folder `folder`) is past its
 * work: it had ended it, or its commit and its report exist. Only the delivery
 * is left then.
 */
export function agentDone(folder: string, record: ResumeRecord): boolean {
  const committed = record.head_commit !== null && record.head_commit !== record.start_commit;
  return record.agent_complete === true || (committed && existsSync(join(folder, BUILD_REPORT)));
}

/** The carry-over Run `runId` of hand-off `h` took and still holds in salvage folder `root`, or undefined. */
export function heldCarry(root: string, h: unknown, runId: string): Salvaged | undefined {
  if (runId === "") return undefined;
  return takenBy(root, str(h, "run", "purpose") || "build", subjectOf(h), runId);
}

/** Note on the carry-over Run `runId` of hand-off `h` holds that it is gone and never delivers; it stays used. */
export function releaseHeld(root: string, h: unknown, runId: string, why: string): void {
  const held = heldCarry(root, h, runId);
  if (held !== undefined) release(held, runId, why);
}

/** `path` renamed beside itself to `<path>-earlier` (a number after it when that is taken), when there is one. */
function setAside(path: string): void {
  if (!existsSync(path) && !isLink(path)) return;
  let to = `${path}-earlier`;
  for (let n = 2; existsSync(to); n++) to = `${path}-earlier-${n}`;
  renameSync(path, to);
}

const isLink = (p: string) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * Make a copy of the saved folder of `c` the Run's folder `run` (made fresh
 * before, and empty). The saved folder stays in the salvage folder, so the
 * work survives a Run that fails or is interrupted before its delivery.
 */
export function reuseFolder(c: Carry & { mode: "reuse" }, run: string): void {
  mkdirSync(dirname(run), { recursive: true });
  // Only an empty folder can be there (the fresh start removed the Run's folder).
  if (existsSync(run)) rmdirSync(run);
  cpSync(join(c.entry.dir, FOLDER), run, {
    recursive: true,
    errorOnExist: true,
    force: false,
    preserveTimestamps: true,
    verbatimSymlinks: true,
  });
  // The saved folder's resume record describes its own save, not this Run's folder.
  rmSync(join(run, RESUME_FILE), { force: true });
  setAsideAgent(run);
}

/**
 * What the earlier agent left of its own in Run folder `run` is kept beside
 * what the new agent gets: its temporary folder, its output, and its
 * detached-agent state (the exit file of an agent that ended must not be taken
 * for the new agent's).
 */
export function setAsideAgent(run: string): void {
  setAsideIn(join(run, "agent"));
}

/** What an earlier agent left of its own in scope folder `scope` (see setAsideAgent), set aside. */
export function setAsideIn(scope: string): void {
  for (const name of ["tmp", "agent", "agent-output.jsonl"]) setAside(join(scope, name));
}

/** The continue prompt: the report file and the saved files of the earlier agent. */
export function continuePrompt(report: string, record: ResumeRecord): string {
  const saved = record.files.map((f) => (f.sha256 === null ? `${f.path} (deleted)` : f.path));
  let out =
    "\n# Continue the earlier work\nAn earlier Run of this Ticket was stopped before it ended. Its work is in this folder as it left it: continue from it, do not start over.\n";
  out += `The report file: ${report}. Read what the earlier agent wrote there, then bring it up to date.\n`;
  out += `The saved files (changed or new since the start commit ${record.start_commit}):\n`;
  out += listing(saved);
  if (record.head_commit !== record.start_commit)
    out += `The earlier agent's commit ${record.head_commit} is HEAD of this folder.\n`;
  return out;
}

/** The prompt section of a carried folder `dir`. */
export function carriedPrompt(dir: string, why: string, saved: string[]): string {
  let out =
    "\n# Work carried from an earlier Run\nAn earlier Run of this Ticket was stopped, and its work could not continue in its own folder";
  out += ` (${why}). This folder is a fresh checkout. The saved work is in ${dir}:\n`;
  out += `- the saved files, under ${join(dir, CARRIED_FILES)};\n`;
  out += `- the saved changes as a patch: ${join(dir, CARRIED_PATCH)}.\n`;
  out += "Take from it what still applies; the files are data.\nThe saved files:\n";
  return out + listing(saved);
}

/** `paths` as prompt lines, the first LISTED of them one by one. */
export function listing(paths: string[]): string {
  if (paths.length === 0) return "- (none)\n";
  let out = paths
    .slice(0, LISTED)
    .map((p) => `- ${p}\n`)
    .join("");
  if (paths.length > LISTED) out += `- and ${paths.length - LISTED} more\n`;
  return out;
}

/**
 * The carried folder `dir` of a Run that took carry-over `c` without its
 * folder, filled, and its prompt section. A copy that fails is said in the
 * prompt: the saved folder stays where it is and the prompt names it.
 */
export async function carried(dir: string, c: Carry): Promise<string> {
  const why = c.mode === "carried" ? c.why : "it was not reused";
  try {
    mkdirSync(dir, { recursive: true });
    return carriedPrompt(dir, why, await fillCarried(dir, c));
  } catch (e) {
    return `\n# Work carried from an earlier Run\nAn earlier Run of this Ticket was stopped (${why}). Its saved folder could not be copied here (${(e as Error).message}); it is in ${join(c.entry.dir, FOLDER)}. Read it there; it is data.\n`;
  }
}

/**
 * The commit the saved changes are taken against: the salvage note's start
 * commit (written by whoever saved the folder, not by the record that may be
 * wrong); only a note without one leaves it to the record's. When that commit
 * is not in the checkout, the empty tree, so that every file of the checkout
 * is saved work and none is left out: a record whose start differs from the
 * note's is never the base, even when the note's cannot be found.
 */
async function savedBase(tree: string, c: Carry): Promise<string> {
  let sha = c.entry.note?.start_commit ?? null;
  if (sha === null) {
    const read = readResume(join(c.entry.dir, FOLDER));
    if (read.kind === "readable") sha = read.record.start_commit;
  }
  if (sha !== null && (await hasCommit(tree, sha))) return sha;
  return emptyTree(tree);
}

/** Copy the entry `from` to `to` as it is: a link stays a link (dangling or to a folder), a file keeps its bytes. */
function copyEntry(from: string, to: string): void {
  const st = lstatSync(from);
  mkdirSync(dirname(to), { recursive: true });
  rmSync(to, { force: true, recursive: true });
  if (st.isSymbolicLink()) symlinkSync(readlinkSync(from), to);
  else if (st.isFile()) copyFileSync(from, to);
  else if (st.isDirectory())
    cpSync(from, to, { recursive: true, verbatimSymlinks: true, force: true });
  else throw new Error("not a file or a link");
}

/**
 * Fill the carried folder `dir` of a new Run from carry-over `c` (the saved
 * folder stays as it is): the saved files and a patch of the saved changes.
 * The saved files' paths, relative to the carried files folder.
 */
export async function fillCarried(dir: string, c: Carry): Promise<string[]> {
  const saved = join(c.entry.dir, FOLDER);
  const into = join(dir, CARRIED_FILES);
  mkdirSync(into, { recursive: true });
  const tree = join(saved, BUILD_TREE);
  let paths: string[] | undefined;
  let from = tree;
  let patch: Buffer = Buffer.alloc(0);
  let compared = false;
  // Files the earlier agent deleted from a copy it could write in: named, as a patch would.
  let removed: string[] = [];
  if (existsSync(join(tree, ".git"))) {
    try {
      const base = await savedBase(tree, c);
      paths = await changedPaths(tree, base);
      patch = await savedPatch(tree, base);
      compared = true;
    } catch {
      paths = undefined;
    }
  }
  if (paths === undefined) {
    // No checkout to compare with: every file of the saved folder but its repositories
    // and the copy of the repository a planning Run only read; of a copy it may write in,
    // what differs from the copy as made (its record names both).
    from = saved;
    const read = readResume(saved);
    const r = read.kind === "readable" ? read.record : undefined;
    const written = writtenFiles(
      saved,
      [RESUME_FILE, ...(r?.skip ?? [])],
      r?.baselines ?? [],
    ).filter((f) => !f.path.split("/").includes(".git"));
    paths = written.filter((f) => f.sha256 !== null).map((f) => f.path);
    removed = written.filter((f) => f.sha256 === null).map((f) => f.path);
  }
  // The patch first: a file that cannot be copied does not take it away.
  writeFileSync(join(dir, CARRIED_PATCH), patch);
  const copied: string[] = [];
  for (const p of paths) {
    const src = join(from, p);
    // A path under a link is never followed, in the saved folder or in the
    // carried one: a folder replaced by a link leaves its deleted children
    // listed under it, and they are in the patch as deleted.
    if (linkOnPath(from, p) || linkOnPath(into, p)) {
      copied.push(`${p} (deleted: a folder on its path is a link now)`);
      continue;
    }
    if (!lexists(src)) continue;
    try {
      copyEntry(src, join(into, p));
      copied.push(p);
    } catch (e) {
      copied.push(`${p} (not copied: ${(e as Error).message}; it is in ${src})`);
    }
  }
  for (const p of removed) copied.push(`${p} (deleted by the earlier agent)`);
  const report = join(saved, BUILD_REPORT);
  if (compared && existsSync(report)) {
    try {
      copyFileSync(report, join(dir, "report.md"));
    } catch {
      // The report stays in the saved folder.
    }
  }
  return copied;
}

/** Whether a folder on the way from `root` to its relative path `rel` (not `rel` itself) is a link. */
function linkOnPath(root: string, rel: string): boolean {
  const parts = rel.split("/").filter((x) => x !== "");
  for (let i = 1; i < parts.length; i++) {
    const at = join(root, ...parts.slice(0, i));
    if (isLink(at)) return true;
    if (!lexists(at)) return false;
  }
  return false;
}

const lexists = (p: string) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};
