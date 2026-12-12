/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The salvage folder of the worker state (`<config>/worker/salvage`): a Run's
// folder that cannot continue where it is moved there untouched, one entry
// per folder: `folder/` (the Run's folder as it was) and `note.json` (run id,
// purpose, subject, start commit, reason, time). An entry is a carry-over for
// the next Run of the same purpose and subject: that Run takes it once
// (`used_by`). One whose subject already got a delivery from another Run stays
// with a note (`superseded_by`). Nothing here is ever deleted.

import { cpSync, existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { files } from "@hitmeup/client";
import { z } from "zod";
import { stateDir } from "./worker-state.ts";

/** The salvage folder of the worker state of config `config`. */
export const salvageRoot = (config: string) => join(stateDir(config), "salvage");

export const NOTE_FILE = "note.json";
export const FOLDER = "folder";

export const SalvageNote = z.object({
  run_id: z.string(),
  purpose: z.string(),
  subject: z.string(),
  start_commit: z.string().nullable(),
  reason: z.string(),
  at: z.string(),
  /** The Run whose delivery the saved Run started from (the hand-off's `previous.run`). */
  previous_run: z.string().nullable().default(null),
  /** The Run that took it, and when. */
  used_by: z.string().nullable().default(null),
  used_at: z.string().nullable().default(null),
  /** The Run whose delivery the subject already has: the carry-over stays. */
  superseded_by: z.string().nullable().default(null),
  notes: z.array(z.object({ at: z.string(), text: z.string() })).default([]),
});
export type SalvageNote = z.infer<typeof SalvageNote>;

/** One entry of the salvage folder; `note` is undefined when its note cannot be read. */
export interface Salvaged {
  dir: string;
  note?: SalvageNote;
  why?: string;
}

/** The purpose a carry-over is matched by: a fix is a build Run of the same Ticket. */
export const carryPurpose = (purpose: string) => (purpose === "fix" ? "build" : purpose);

/** Move `from` to `to` as it is: a rename, else (another file system) a whole copy, then the original goes. */
export function moveFolder(from: string, to: string): void {
  try {
    renameSync(from, to);
    return;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
  }
  cpSync(from, to, {
    recursive: true,
    errorOnExist: true,
    force: false,
    preserveTimestamps: true,
    verbatimSymlinks: true,
  });
  rmSync(from, { recursive: true, force: true });
}

const stamp = (d: Date) =>
  d
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");

export interface SalvageInput {
  run_id: string;
  purpose: string;
  subject: string;
  start_commit: string | null;
  reason: string;
  previous_run?: string | null;
  at?: Date;
}

/** Move Run folder `folder` untouched into the salvage folder `root`, with its note; the entry. */
export function salvage(root: string, folder: string, input: SalvageInput): Salvaged {
  const at = input.at ?? new Date();
  files.createDir(root);
  let dir = join(root, `${stamp(at)}-${input.run_id.toLowerCase()}`);
  for (let n = 2; existsSync(dir); n++)
    dir = join(root, `${stamp(at)}-${input.run_id.toLowerCase()}-${n}`);
  files.createDir(dir);
  const note: SalvageNote = {
    run_id: input.run_id,
    purpose: input.purpose,
    subject: input.subject,
    start_commit: input.start_commit,
    reason: input.reason,
    at: at.toISOString(),
    previous_run: input.previous_run ?? null,
    used_by: null,
    used_at: null,
    superseded_by: null,
    notes: [],
  };
  // The note first: a folder in the salvage folder always says whose it is.
  saveNote(dir, note);
  moveFolder(folder, join(dir, FOLDER));
  return { dir, note };
}

export function saveNote(dir: string, note: SalvageNote): void {
  files.save(dir, NOTE_FILE, JSON.stringify(note, null, 2));
}

/** Every entry of the salvage folder `root`, oldest first. */
export function listSalvaged(root: string): Salvaged[] {
  let names: string[];
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
  return names.map((name) => {
    const dir = join(root, name);
    try {
      return { dir, note: SalvageNote.parse(files.loadJson(dir, NOTE_FILE)) };
    } catch (e) {
      return { dir, why: (e as Error).message };
    }
  });
}

/** Whether entry `s` still waits for a Run to take it. */
export const isCarryOver = (s: Salvaged) =>
  s.note !== undefined && s.note.used_by === null && s.note.superseded_by === null;

/** The oldest carry-over of `purpose` and `subject` in `root` not yet taken. */
export function carryOverFor(root: string, purpose: string, subject: string): Salvaged | undefined {
  if (subject === "") return undefined;
  return listSalvaged(root).find(
    (s) =>
      isCarryOver(s) &&
      s.note?.subject === subject &&
      carryPurpose(s.note.purpose) === carryPurpose(purpose),
  );
}

/**
 * The entry of `purpose` and `subject` that Run `runId` already took: the same
 * Run asks again after an interruption and gets its own entry back, whose
 * saved folder was never moved out.
 */
export function takenBy(
  root: string,
  purpose: string,
  subject: string,
  runId: string,
): Salvaged | undefined {
  if (subject === "") return undefined;
  return listSalvaged(root).find(
    (s) =>
      s.note?.used_by === runId &&
      s.note.superseded_by === null &&
      s.note.subject === subject &&
      carryPurpose(s.note.purpose) === carryPurpose(purpose) &&
      existsSync(join(s.dir, FOLDER)),
  );
}

/** Mark `s` taken by Run `runId`: it is never given to another Run. */
export function markUsed(s: Salvaged, runId: string, at = new Date()): void {
  if (s.note === undefined) throw new Error(`${s.dir}: the salvage note cannot be read`);
  s.note.used_by = runId;
  s.note.used_at = at.toISOString();
  saveNote(s.dir, s.note);
}

/**
 * Note on `s` that Run `runId`, which took it, is gone and never delivers.
 * `s` stays used: a carry-over is given to one Run only, and its saved folder
 * stays here.
 */
export function release(s: Salvaged, runId: string, why: string, at = new Date()): void {
  if (s.note === undefined || s.note.used_by !== runId) return;
  s.note.notes.push({
    at: at.toISOString(),
    text: `Run ${runId}, which took it, is gone (${why}): it stays used, the saved work stays here`,
  });
  saveNote(s.dir, s.note);
}

/** Add `text` to the notes of `s`. */
export function addNote(s: Salvaged, text: string, at = new Date()): void {
  if (s.note === undefined) return;
  s.note.notes.push({ at: at.toISOString(), text });
  saveNote(s.dir, s.note);
}

/** The view of `s` in `hmu worker status`. */
export function salvagedView(s: Salvaged): Record<string, unknown> {
  const folder = join(s.dir, FOLDER);
  const base = { dir: s.dir, folder: existsSync(folder) ? folder : null };
  if (s.note === undefined) return { ...base, note_error: s.why ?? "" };
  const { notes, ...rest } = s.note;
  return { ...base, ...rest, notes };
}

/** What `hmu worker status` shows of the salvage folder: the carry-overs not yet taken, and every salvaged folder. */
export function salvageStatus(config: string): {
  carry_overs: Record<string, unknown>[];
  salvaged: Record<string, unknown>[];
} {
  const all = listSalvaged(salvageRoot(config));
  return {
    carry_overs: all.filter(isCarryOver).map(salvagedView),
    salvaged: all.map(salvagedView),
  };
}

/** The text lines of the salvage folder in `hmu worker status --text`. */
export function salvageLines(config: string): string[] {
  const all = listSalvaged(salvageRoot(config));
  const out: string[] = [];
  const carry = all.filter(isCarryOver);
  out.push(carry.length === 0 ? "carry-overs: none" : `carry-overs: ${carry.length}`);
  for (const s of carry) {
    const n = s.note as SalvageNote;
    out.push(
      `  ${n.purpose} ${n.subject}: run ${n.run_id}, start ${n.start_commit ?? "-"}, ${n.reason} (${n.at}) in ${join(s.dir, FOLDER)}`,
    );
  }
  out.push(all.length === 0 ? "salvaged folders: none" : `salvaged folders: ${all.length}`);
  for (const s of all) {
    const n = s.note;
    if (n === undefined) {
      out.push(`  ${s.dir}: the note cannot be read (${s.why ?? ""})`);
      continue;
    }
    let state = "waiting for the next Run";
    if (n.used_by !== null) state = `taken by run ${n.used_by}`;
    else if (n.superseded_by !== null)
      state = `stays: the subject has a delivery from run ${n.superseded_by}`;
    out.push(`  ${s.dir}: ${n.purpose} ${n.subject}, run ${n.run_id}, ${n.reason}; ${state}`);
    for (const x of n.notes) out.push(`    ${x.at}: ${x.text}`);
  }
  return out;
}
