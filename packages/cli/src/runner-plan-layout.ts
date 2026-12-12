/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The planning purposes that run an agent through Job.agent and have no build
// checkout (no Rust counterpart): a shape Run, a lead Run and a coordinator
// job. Each works in one scope folder of its Run folder (`shape/`, `lead/`,
// `coordinate/`): the copy of the repository it reads (`tree/`; a coordinator
// job's is an empty folder it works in), its data files and its result file.
// What is saved of it is what it wrote: the resume record names the result file
// and lists every file of the Run folder with its hash, but the copy of the
// repository, which the start gives again; of a copy the agent may write in (a
// shape Run's), the files that differ from the copy as it was made are listed
// too, against the listing of it made then. The start is the context
// the claim gave: the base commit the plan reads, or, for a coordinator job, a
// digest of its question, its Ticket, its Request and its thread.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { SHAPE_BYTES } from "@hitmeup/proto";
import { type CarryKind, subjectOf } from "./carry-kind.ts";
import { listing } from "./carry-over.ts";
import { at } from "./json.ts";
import { LEAD_RESULT, parseDecision } from "./runner-lead-decision.ts";
import { str } from "./runner-place.ts";
import { parseResult, RESULT_BYTES } from "./runner-shape.ts";
import * as kept from "./runner-state.ts";
import { writeBaseline } from "./saved-files.ts";
import { checkManifest, type ResumeRead, type ResumeRecord, type SaveInput } from "./saved-work.ts";

/** Where a planning purpose works in its Run folder, and how its Run starts and ends there. */
export interface PlanLayout {
  purpose: "shape" | "lead" | "coordinate";
  /** The scope folder's name (a later one of the same Run is `<scope>-2`). */
  scope: string;
  /** The result file's name in the scope. */
  output: string;
  /**
   * What of the scope's `tree` is saved work: nothing (`read`: a copy of the
   * repository the agent cannot write to), what differs from the copy as it was
   * made (`copy`: a copy of the repository the agent may write in), or every
   * file (`work`: an empty folder the agent works in).
   */
  tree: "read" | "copy" | "work";
  /** Whether a fresh start makes the Run folder again (a coordinator job leaves its earlier claim's copies). */
  restart: boolean;
  /** What the Run is about, in the texts: the Request, the Ticket, the question. */
  noun: string;
  /** Whether the result file in scope folder `scope` holds a whole result: then no agent needs to run. */
  complete: (scope: string) => boolean;
}

/** The reply file of a coordinator job, and the most it may hold (bytes). */
export const REPLY = "reply.txt";
export const REPLY_BYTES = 64 * 1024;

/** The text of file `path`, at most `max` bytes; throws when it is larger or missing. */
function bounded(path: string, max: number): string {
  if (statSync(path).size > max) throw new Error(`${basename(path)} is larger than ${max} bytes`);
  return readFileSync(path, "utf8");
}

/** Whether `f` returns without throwing. */
const holds = (f: () => unknown): boolean => {
  try {
    f();
    return true;
  } catch {
    return false;
  }
};

/** The layout of the planning Run of hand-off `h` (of `purpose`); undefined for any other purpose. */
export function planLayout(h: unknown, purpose = str(h, "run", "purpose")): PlanLayout | undefined {
  if (purpose === "shape")
    return {
      purpose,
      scope: "shape",
      output: "shape.json",
      // The Coordinator is told not to change the repository, but its copy is writable.
      tree: "copy",
      restart: true,
      noun: "the Request",
      complete: (s) => holds(() => parseResult(h, bounded(join(s, "shape.json"), RESULT_BYTES))),
    };
  if (purpose === "lead")
    return {
      purpose,
      scope: "lead",
      output: LEAD_RESULT,
      // Made read-only before the lead starts (runner-lead-tree.ts).
      tree: "read",
      restart: true,
      noun: "the Ticket",
      complete: (s) => holds(() => parseDecision(h, bounded(join(s, LEAD_RESULT), SHAPE_BYTES))),
    };
  if (purpose === "coordinate")
    return {
      purpose,
      scope: "coordinate",
      output: REPLY,
      tree: "work",
      restart: false,
      noun: "the question",
      // Plain words have no form that tells a whole reply from one cut mid-write:
      // only the Coordinator's own good end (the record's agent_complete) does.
      complete: () => false,
    };
  return undefined;
}

/** Whether kept Run `k` is a planning Run that keeps its work (a shape Run or a lead Run). */
export const isPlanKept = (k: kept.Kept): boolean => kept.isShape(k) || kept.isLead(k);

/** The start of a coordinator job of claim `h`: a digest of what it answers. */
export function questionOf(h: unknown): string {
  const what = ["question", "ticket", "request", "thread"].map((k) => at(h, k) ?? null);
  return `question:${createHash("sha256").update(JSON.stringify(what)).digest("hex")}`;
}

/** Whether `name` is the name of a scope of `layout`: `shape`, `shape-2`, and so on. */
const isScope = (layout: PlanLayout, name: string): boolean =>
  name === layout.scope || new RegExp(`^${layout.scope}-[0-9]+$`).test(name);

/** The scope folders of `layout` in Run folder `folder`, in the order they were made. */
export function scopesOf(folder: string, layout: PlanLayout): string[] {
  let names: string[];
  try {
    names = readdirSync(folder, { withFileTypes: true })
      .filter((e) => e.isDirectory() && isScope(layout, e.name))
      .map((e) => e.name);
  } catch {
    return [];
  }
  const n = (s: string) => (s === layout.scope ? 1 : Number(s.slice(layout.scope.length + 1)));
  return names.sort((a, b) => n(a) - n(b)).map((s) => join(folder, s));
}

/** The resume record input of planning Run `h` in Run folder `run`, its scope `scope`. */
export function planSave(
  h: unknown,
  layout: PlanLayout,
  run: string,
  scope: string,
  start: string | null,
  complete: boolean,
  reason: string,
): SaveInput {
  const rel = relative(run, scope);
  const tree = `${rel}/tree`;
  return {
    run_id: str(h, "run", "id"),
    reason,
    purpose: layout.purpose,
    subject: subjectOf(h),
    start_commit: start,
    tree: null,
    report: `${rel}/${layout.output}`,
    agent_complete: complete,
    ...(layout.tree === "read" ? { skip: [tree] } : {}),
    ...(layout.tree === "copy" ? { baselines: [tree] } : {}),
  };
}

/** Note what the fresh scope `scope` of Run folder `run` holds before its agent starts (a writable copy's files). */
export function noteFilled(layout: PlanLayout, run: string, scope: string): void {
  if (layout.tree === "copy") writeBaseline(run, `${relative(run, scope)}/tree`);
}

/** Why `r` is not the resume record of a Run of `layout`; undefined when it is. */
function foreign(layout: PlanLayout, r: ResumeRecord): string | undefined {
  const path = r.report?.path;
  if (r.tree !== null || r.purpose !== layout.purpose || path === undefined)
    return `its resume record is not of a ${layout.purpose} Run`;
  if (basename(path) !== layout.output || !isScope(layout, dirname(path)))
    return `its resume record names no result file of a ${layout.purpose} Run`;
  return undefined;
}

/** The scope folder resume record `r` names in Run folder `run`. */
export const scopeOfRecord = (run: string, r: ResumeRecord): string =>
  join(run, dirname(r.report?.path ?? ""));

/** Whether the agent of the saved Run `r` (its folder `run`) is past its work. */
const doneOf = (layout: PlanLayout, run: string, r: ResumeRecord): boolean =>
  r.agent_complete === true || layout.complete(scopeOfRecord(run, r));

/** The saved folder of a planning Run, for the carry-over it leaves. */
export const planKind = (layout: PlanLayout): CarryKind => ({
  foreign: (r) => foreign(layout, r),
  done: (folder, r) => doneOf(layout, folder, r),
});

/** Why Run folder `run` of `layout` cannot continue from what `read` found; undefined when it can. */
export async function unusablePlan(
  run: string,
  read: ResumeRead,
  layout: PlanLayout,
): Promise<string | undefined> {
  if (read.kind === "missing") return "the folder has no resume record";
  if (read.kind === "unreadable") return `its resume record is unreadable (${read.why})`;
  if (read.kind === "unknown-format")
    return `its resume record has an unknown format (${JSON.stringify(read.format)})`;
  const other = foreign(layout, read.record);
  if (other !== undefined) return other;
  const differs = await checkManifest(run, read.record);
  return differs === undefined ? undefined : `its folder does not match its manifest (${differs})`;
}

/** The continue prompt of a planning Run in Run folder `run`: its result file and the files it wrote. */
export function continuePlanPrompt(layout: PlanLayout, run: string, r: ResumeRecord): string {
  const result = join(scopeOfRecord(run, r), layout.output);
  const saved = r.files.map((f) => `${join(run, f.path)}${f.sha256 === null ? " (deleted)" : ""}`);
  return (
    `\n# Continue the earlier work\nAn earlier Run of ${layout.noun} was stopped before it ended. What it wrote is in its folder as it left it: continue from it, do not start over.\n` +
    `The result file: ${result}. Read what the earlier agent wrote there, if anything, then write the whole result there.\n` +
    `The files it wrote:\n${listing(saved)}`
  );
}
