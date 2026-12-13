/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { files } from "@hitmeup/client";
import { z } from "zod";
import type { Env } from "./env.ts";
import { lockSync } from "./lock.ts";
import { legacySalvageRoot, salvageRoots } from "./salvage-location.ts";

/** The intended location, including the legacy directory on older configs. */
export function salvageRoot(config: string): string {
  return (
    salvageRoots({ configDir: config, var: (key) => process.env[key] })[0] ??
    legacySalvageRoot(config)
  );
}
export { salvage } from "./salvage-transfer.ts";
export type SalvageRoots = string | readonly string[];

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
  active: z.boolean().optional(),
  source_pending: z.boolean().optional(),
  bytes: z.number().nonnegative().optional(),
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

export interface SalvageInput {
  run_id: string;
  purpose: string;
  subject: string;
  start_commit: string | null;
  reason: string;
  previous_run?: string | null;
  at?: Date;
}

export function noteFor(input: SalvageInput): SalvageNote {
  return {
    run_id: input.run_id,
    purpose: input.purpose,
    subject: input.subject,
    start_commit: input.start_commit,
    reason: input.reason,
    at: (input.at ?? new Date()).toISOString(),
    previous_run: input.previous_run ?? null,
    used_by: null,
    used_at: null,
    superseded_by: null,
    notes: [],
  };
}

export function saveNote(dir: string, note: SalvageNote): void {
  files.save(dir, NOTE_FILE, JSON.stringify(note, null, 2));
}

export function readEntry(dir: string): Salvaged {
  try {
    if (!lstatSync(join(dir, FOLDER)).isDirectory()) throw new Error("missing saved folder");
    const note = SalvageNote.parse(files.loadJson(dir, NOTE_FILE));
    return { dir, note };
  } catch (e) {
    return { dir, why: (e as Error).message };
  }
}

/** Every entry of the salvage folder `root`, oldest first. */
export function listSalvaged(root: SalvageRoots): Salvaged[] {
  if (typeof root !== "string")
    return root
      .flatMap(listSalvaged)
      .sort((a, b) => (a.note?.at ?? a.dir).localeCompare(b.note?.at ?? b.dir));
  let names: string[];
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
  return names
    .map((name) => readEntry(join(root, name)))
    .sort((a, b) => (a.note?.at ?? a.dir).localeCompare(b.note?.at ?? b.dir));
}

export const salvageLock = (root: string) => lockSync(join(root, ".lock"));
export const entryId = () => randomUUID();

/** Whether entry `s` still waits for a Run to take it. */
export const isCarryOver = (s: Salvaged) =>
  s.note !== undefined &&
  s.note.used_by === null &&
  s.note.superseded_by === null &&
  s.note.source_pending !== true;

/** The oldest carry-over of `purpose` and `subject` in `root` not yet taken. */
export function carryOverFor(
  root: SalvageRoots,
  purpose: string,
  subject: string,
): Salvaged | undefined {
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
  root: SalvageRoots,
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
  s.note.active = true;
  saveNote(s.dir, s.note);
}

export function finishCarry(s: Salvaged, runId: string): void {
  using _guard = salvageLock(dirname(s.dir));
  const { note } = readEntry(s.dir);
  if (note?.used_by !== runId || note.active !== true) return;
  note.active = false;
  saveNote(s.dir, note);
}

/**
 * Note on `s` that Run `runId`, which took it, is gone and never delivers.
 * `s` stays used: a carry-over is given to one Run only, and its saved folder
 * stays here.
 */
export function release(s: Salvaged, runId: string, why: string, at = new Date()): void {
  if (s.note === undefined || s.note.used_by !== runId) return;
  const text = `Run ${runId}, which took it, is gone (${why}): it stays used, the saved work stays here`;
  if (s.note.notes.some((n) => n.text === text)) return;
  s.note.notes.push({ at: at.toISOString(), text });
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
export function salvageStatus(env: Pick<Env, "configDir" | "var">): {
  carry_overs: Record<string, unknown>[];
  salvaged: Record<string, unknown>[];
} {
  const all = listSalvaged(salvageRoots(env)).filter((s) => s.note?.source_pending !== true);
  return {
    carry_overs: all.filter(isCarryOver).map(salvagedView),
    salvaged: all.map(salvagedView),
  };
}

/** The text lines of the salvage folder in `hmu worker status --text`. */
export function salvageLines(env: Pick<Env, "configDir" | "var">): string[] {
  const all = listSalvaged(salvageRoots(env)).filter((s) => s.note?.source_pending !== true);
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
