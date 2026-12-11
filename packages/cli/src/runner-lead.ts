/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A lead Run: the lead agent reads the hand-off of a Ticket the reviews could
// not settle and gives one decision. When the Ticket came through a reviewer's
// cannot_check, the lead may ask for a repeated test run (the same rerun.json
// as a reviewer); the Runner serves it in the same session with the shared
// executor and bounds, and the result comes back before the decision.
//
// No Rust counterpart: the Coordinator's Runner pins a read-only copy of the
// repository at the hand-off's base commit, writes the hand-off as data files,
// runs the lead agent and reads its one decision strictly (zod,
// `lead.Decision`). A result that is not one decision in the required form is
// a refusal: its public text names only schema fields and positions, and the
// raw result is kept on this machine like a shape refusal.

import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { lead, SHAPE_BYTES } from "@hitmeup/proto";
import type { z } from "zod";
import { at } from "./json.ts";
import type { RunnerConfig } from "./runner-config.ts";
import { transport } from "./runner-git-author.ts";
import type { Job } from "./runner-job.ts";
import { leadPrompt, writeLeadData } from "./runner-lead-prompt.ts";
import { leadFollow, leadRepeatSection } from "./runner-lead-rerun.ts";
import { setReadOnly } from "./runner-lead-tree.ts";
import { runLimitMs } from "./runner-limit.ts";
import { indexPath, runDir } from "./runner-place.ts";
import { closeDir, openDir, readNamed } from "./runner-report.ts";
import { jobHost, type RepeatHost, runRepeats } from "./runner-rerun.ts";
import { REPEAT_REQUEST_BYTES, RERUN, RERUN_ENV } from "./runner-review-rerun.ts";
import { publicRefusal } from "./runner-shape.ts";
import { notAllowed, str, withPrompt } from "./runner-start.ts";
import { useStore } from "./runner-store.ts";
import { parseStrict, type StrictJsonError } from "./runner-strict-json.ts";
import { ValidationFailure } from "./runner-validation.ts";

/** The name of the lead's result file. */
export const LEAD_RESULT = "lead-decision.json";
/** The decision file of a lead Run (the lead's result file). */
export const DECISION = LEAD_RESULT;
/** A refused decision goes back to the lead this many times. */
const CORRECTIONS = 2;

/** Why the hand-off `h` of a lead Run is not what this machine's owner allowed; undefined when it is. */
export function leadDenied(cfg: RunnerConfig, h: unknown): string | undefined {
  const allow = cfg.repos[str(h, "repo", "name")];
  if (
    allow === undefined ||
    allow.url !== str(h, "repo", "url") ||
    allow.base !== str(h, "repo", "base")
  ) {
    return "The repository differs from the Coordinator's approved binding.";
  }
  return undefined;
}

/** The kinds of decision, as a refusal names them. */
const KINDS = "rewrite, split, replan, close, accept, ask";

/** The place of an issue, in schema names and positions from 1: `.tickets[2].title`. */
const placeOf = (path: readonly PropertyKey[]) =>
  path.map((p) => (typeof p === "number" ? `[${p + 1}]` : `.${String(p)}`)).join("");

/** One zod issue said by schema fields only (an unknown key is never named). */
function issueText(i: z.core.$ZodIssue): string {
  const where = `Lead decision${placeOf(i.path)}`;
  switch (i.code) {
    case "unrecognized_keys":
      return `${where} contains an unknown field.`;
    case "invalid_union": {
      const top = i.path.at(-1) === "kind" ? i.path.slice(0, -1) : i.path;
      return `Lead decision${placeOf(top)}.kind must be one of ${KINDS}.`;
    }
    case "invalid_type":
      return /received undefined$/.test(i.message)
        ? `${where} is missing.`
        : `${where} must be a ${i.expected}.`;
    case "invalid_value":
      return `${where} must be a supported choice.`;
    default:
      // Our own texts (limits, options, the split's numbers) name schema fields only.
      return `${where}: ${i.message}`;
  }
}

/**
 * The lead's result `raw` for hand-off `h`, read strictly: one decision of
 * `lead.Decision`, and an accept names the Ticket's current candidate.
 * Throws a ValidationFailure.
 */
export function parseDecision(h: unknown, raw: string): lead.Decision {
  let value: unknown;
  try {
    value = parseStrict(raw);
  } catch (e) {
    const j = e as StrictJsonError;
    throw new ValidationFailure(
      `Invalid lead JSON at line ${j.line}, column ${j.column}: ${j.kind} fault.`,
      j.message,
    );
  }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new ValidationFailure("Lead decision must be an object.");
  const typed = lead.Decision.safeParse(value);
  if (!typed.success) {
    const first = typed.error.issues[0];
    throw new ValidationFailure(
      first === undefined ? "Invalid lead decision: field type fault." : issueText(first),
      typed.error.message,
    );
  }
  const d = typed.data;
  if (d.kind === "accept") {
    const current = at(at(h, "ticket"), "candidate");
    if (typeof current !== "string" || current === "")
      throw new ValidationFailure(
        "Lead decision.candidate: the Ticket has no candidate to accept.",
      );
    if (d.candidate !== current)
      throw new ValidationFailure(
        "Lead decision.candidate is not the Ticket's current candidate.",
        `expected ${current}`,
      );
  }
  return d;
}

/**
 * The whole prompt of a lead Run of hand-off `h`; `file` is the decision file,
 * `data` the folder of the data files. `session`: the program keeps one
 * session, so a repeat request can be served before the decision.
 */
export function leadWords(h: unknown, file: string, session: boolean, data = ""): string {
  return leadPrompt(h, data, file, leadRepeatSection(h, session));
}

/** What the lead's session needs from its Run: the files, and the executor of a repeat request. */
export interface LeadSession {
  words: string;
  follow: (said: string) => Promise<string | undefined>;
  /** After the lead ended: its decision; a refusal throws (a Refused keeps the raw result). */
  result: (said: string) => lead.Decision;
}

/**
 * The lead's decision text of one turn: the file, else a JSON object in its
 * last message. Throws an Error when there is neither.
 */
function decisionText(read: () => string, said: string): string {
  try {
    return read();
  } catch (e) {
    const t = said.trim();
    const [from, to] = [t.indexOf("{"), t.lastIndexOf("}")];
    if ((e as { code?: unknown }).code === "ENOENT" && from >= 0 && to > from)
      return t.slice(from, to + 1);
    throw new Error(`The lead did not leave a readable result: ${(e as Error).message}`);
  }
}

/** A refused decision: the public text, the private one, and the raw result to keep here. */
class Refused extends ValidationFailure {
  constructor(
    why: ValidationFailure,
    readonly raw: string,
  ) {
    super(why.publicText, why.privateText);
    this.message = `The lead did not give a valid decision: ${why.publicText}`;
  }
}

/** Read and parse one turn's decision; a refusal throws Refused, a missing result an Error. */
function readDecision(h: unknown, read: () => string, said: string): lead.Decision {
  const raw = decisionText(read, said);
  try {
    return parseDecision(h, raw);
  } catch (e) {
    if (e instanceof ValidationFailure) throw new Refused(e, raw);
    throw e;
  }
}

/**
 * The session of one lead Run. `readResult` reads the decision file,
 * `readRequest` reads and removes the repeat request (undefined: none),
 * `resetDecision` removes a refused decision, `repeat` serves a valid
 * request (undefined: this Run offers none). `data` is the data folder.
 */
export function leadSession(
  h: unknown,
  file: string,
  readResult: () => string,
  readRequest: () => string | undefined,
  resetDecision: () => void,
  repeat: ((req: Parameters<typeof runRepeats>[1]) => Promise<string>) | undefined,
  data = "",
): LeadSession {
  let asked = 0;
  let kept: lead.Decision | undefined;
  const check = async (said: string): Promise<string | undefined> => {
    try {
      kept = parseDecision(h, decisionText(readResult, said));
      return undefined;
    } catch (e) {
      if (asked >= CORRECTIONS) return undefined;
      asked++;
      resetDecision();
      // Only the public text goes back: schema fields and positions, never the raw result.
      const why = e instanceof ValidationFailure ? e.publicText : (e as Error).message;
      return `\nYour decision was refused: ${why}\nWrite it again to ${file}, as one JSON object in one of the six forms. Then stop.\n`;
    }
  };
  return {
    words: leadWords(h, file, repeat !== undefined, data),
    follow: repeat === undefined ? check : leadFollow(readRequest, repeat, check),
    result: (said) => kept ?? readDecision(h, readResult, said),
  };
}

/**
 * Run the lead agent of `job` in `tree` with the data files in `data`, and
 * read its decision from `scope`: the end `{decision}`. A refused result
 * throws an Error with the public refusal (the raw result is kept here).
 * `repeat` serves the lead's repeat requests (undefined: none offered).
 */
export async function leadDecide(
  job: Job,
  tree: string,
  data: string,
  scope: string,
  repeat?: (req: Parameters<typeof runRepeats>[1]) => Promise<string>,
): Promise<{ decision: lead.Decision }> {
  const h = job.handoff;
  const result = join(scope, LEAD_RESULT);
  const rerunFile = join(scope, RERUN);
  const open = openDir(scope);
  try {
    const s = leadSession(
      h,
      result,
      () => readNamed(open, LEAD_RESULT, SHAPE_BYTES),
      () => {
        const text = readNamed(open, RERUN, REPEAT_REQUEST_BYTES);
        rmSync(rerunFile, { force: true });
        return text;
      },
      () => rmSync(result, { force: true }),
      repeat,
      data,
    );
    const [argv, stdin] = await withPrompt(job, s.words);
    const more: [string, string][] = [
      ["HMU_LEAD_RESULT", result],
      ["HMU_RUN_DECISION", result],
      ["HMU_LEAD_DATA", data],
      [RERUN_ENV, rerunFile],
    ];
    const ran = await job.agent(
      argv,
      tree,
      stdin,
      runLimitMs(job.cfg, h),
      more,
      job.continues(argv) ? s.follow : undefined,
    );
    if (!ran.ok()) throw new Error(ran.why("the lead"));
    try {
      return { decision: s.result(ran.out) };
    } catch (e) {
      if (e instanceof Refused) throw new Error(publicRefusal(job.j.state, job.id, e, e.raw));
      throw e;
    }
  } finally {
    closeDir(open);
  }
}

/** The executor of the lead's repeat requests, when its hand-off and program allow them. */
async function repeatOf(
  job: Job,
  git: ReturnType<typeof transport>,
  m: string,
): Promise<((req: Parameters<typeof runRepeats>[1]) => Promise<string>) | undefined> {
  const h = job.handoff;
  // A repeat request needs the candidate and the profile, and a program that keeps one session.
  const rep = at(h, "repeat");
  if (!job.continues(job.j.argv) || rep === null || rep === undefined) return undefined;
  const profile = at(rep, "profile");
  const synthetic = { run: at(h, "run"), repo: at(h, "repo"), profile };
  if (notAllowed(job.cfg, synthetic) !== undefined) return undefined;
  const [ref, head] = [str(rep, "ref"), str(rep, "head_sha")];
  await git.fetchCommit(m, m, ref, head);
  const host: RepeatHost = { ...jobHost(job, git, m, head), handoff: { profile } };
  return (req) => runRepeats(host, req);
}

/** A lead Run: one decision on a Ticket that reviews could not settle. */
export async function leadRun(job: Job): Promise<Record<string, unknown>> {
  const h = job.handoff;
  const denied = leadDenied(job.cfg, h);
  if (denied !== undefined) throw new Error(denied);
  const [name, url, branch] = [
    str(h, "repo", "name"),
    str(h, "repo", "url"),
    str(h, "repo", "base"),
  ];
  const git = transport(job.cfg.git_env);
  const m = await useStore(git, job.cfg, job.j.state, name);
  const head = await git.base(m, url, branch);
  const wanted = str(h, "repo", "base_sha");
  const base = wanted === "" ? head : wanted;
  if (base !== head && !(await git.contains(m, base, head)))
    throw new Error("The base commit of the hand-off is not in the base branch.");
  const run = runDir(job.j.state, name, job.id);
  // A copy an earlier attempt left read-only is made writable to be removed,
  // after the scan found no error (a kept folder is not touched).
  await job.restart(() => setReadOnly(join(run, "lead", "tree"), false));
  mkdirSync(run, { recursive: true });
  const repeat = await repeatOf(job, git, m);
  const scope = await job.fresh("lead");
  const tree = join(scope, "tree");
  try {
    // The lead reads the files; its folder is no repository, and it cannot write to it.
    // The data files and the decision stay beside it, outside the read-only tree.
    await git.copy(m, { dir: tree, index: indexPath(job.j.state, job.id, "lead") }, base);
    setReadOnly(tree, true);
    const data = join(scope, "data");
    mkdirSync(data);
    writeLeadData(h, data);
    return await leadDecide(job, tree, data, scope, repeat);
  } finally {
    setReadOnly(tree, false);
    await job.drop(scope);
  }
}
