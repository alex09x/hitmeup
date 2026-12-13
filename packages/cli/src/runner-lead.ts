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
// raw result is kept on this machine like a shape refusal. A lead Run that
// was handed over, preserved or left a carry-over goes on from its saved work
// (runner-plan-work.ts).

import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type lead, SHAPE_BYTES } from "@hitmeup/proto";
import { safeAgentResult } from "./agent-key-result.ts";
import { at } from "./json.ts";
import type { RunnerConfig } from "./runner-config.ts";
import type { Done } from "./runner-exec.ts";
import { transport } from "./runner-git-author.ts";
import type { Job } from "./runner-job.ts";
import { LEAD_RESULT, parseDecision } from "./runner-lead-decision.ts";
import { leadPrompt, writeLeadData } from "./runner-lead-prompt.ts";
import { leadFollow, leadRepeatSection } from "./runner-lead-rerun.ts";
import { setReadOnly } from "./runner-lead-tree.ts";
import { runLimitMs } from "./runner-limit.ts";
import { indexPath, runDir } from "./runner-place.ts";
import { type PlanLayout, planLayout } from "./runner-plan-layout.ts";
import { planWork } from "./runner-plan-work.ts";
import { closeDir, openDir, type Pinned, readNamed } from "./runner-report.ts";
import { jobHost, type RepeatHost, runRepeats } from "./runner-rerun.ts";
import { REPEAT_REQUEST_BYTES, RERUN, RERUN_ENV } from "./runner-review-rerun.ts";
import { publicRefusal } from "./runner-shape.ts";
import { notAllowed, str, withPrompt } from "./runner-start.ts";
import { useStore } from "./runner-store.ts";
import { ValidationFailure } from "./runner-validation.ts";

export { LEAD_RESULT, parseDecision };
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

/**
 * The whole prompt of a lead Run of hand-off `h`; `file` is the decision file,
 * `data` the folder of the data files. `session`: the program keeps one
 * session, so a repeat request can be served before the decision.
 */
export function leadWords(
  h: unknown,
  file: string,
  session: boolean,
  data = "",
  extra = "",
): string {
  return leadPrompt(h, data, file, leadRepeatSection(h, session) + extra);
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
function readDecision(h: unknown, read: () => string, said: string, keyed = false): lead.Decision {
  const raw = decisionText(read, said);
  try {
    const decision = parseDecision(h, raw);
    return keyed ? safeAgentResult(decision) : decision;
  } catch (e) {
    if (e instanceof ValidationFailure) {
      if (keyed) throw new Error(e.publicText);
      throw new Refused(e, raw);
    }
    throw e;
  }
}

/**
 * The session of one lead Run. `readResult` reads the decision file,
 * `readRequest` reads and removes the repeat request (undefined: none),
 * `resetDecision` removes a refused decision, `repeat` serves a valid
 * request (undefined: this Run offers none). `data` is the data folder;
 * `extra` goes into the prompt (the earlier work a Run continues from).
 */
export function leadSession(
  h: unknown,
  file: string,
  readResult: () => string,
  readRequest: () => string | undefined,
  resetDecision: () => void,
  repeat: ((req: Parameters<typeof runRepeats>[1]) => Promise<string>) | undefined,
  data = "",
  extra = "",
  keyed = false,
): LeadSession {
  let asked = 0;
  let kept: lead.Decision | undefined;
  const check = async (said: string): Promise<string | undefined> => {
    try {
      kept = readDecision(h, readResult, said, keyed);
      return undefined;
    } catch (e) {
      if (asked >= CORRECTIONS) return undefined;
      asked++;
      if (!keyed) resetDecision();
      // Only the public text goes back: schema fields and positions, never the raw result.
      const why = e instanceof ValidationFailure ? e.publicText : (e as Error).message;
      return `\nYour decision was refused: ${why}\nWrite it again to ${file}, as one JSON object in one of the six forms. Then stop.\n`;
    }
  };
  return {
    words: leadWords(h, file, repeat !== undefined, data, extra),
    follow: repeat === undefined ? check : leadFollow(readRequest, repeat, check),
    result: (said) => kept ?? readDecision(h, readResult, said, keyed),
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
  repeat?: Repeat,
): Promise<{ decision: lead.Decision }> {
  const open = openDir(scope);
  try {
    const [ran, s] = await leadAgent(job, tree, data, scope, open, repeat);
    return leadEnd(job, ran, s, open);
  } finally {
    closeDir(open);
  }
}

/** The executor of a lead's repeat requests. */
type Repeat = (req: Parameters<typeof runRepeats>[1]) => Promise<string>;

/**
 * Run the lead agent of `job` in `tree` with the data files in `data`, its
 * scope `scope` pinned as `open`, and `extra` in its prompt: how it ended,
 * and its session.
 */
async function leadAgent(
  job: Job,
  tree: string,
  data: string,
  scope: string,
  open: Pinned,
  repeat?: Repeat,
  extra = "",
): Promise<[Done, LeadSession]> {
  const h = job.handoff;
  const result = join(scope, LEAD_RESULT);
  const rerunFile = join(scope, RERUN);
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
    extra,
    job.j.key !== undefined,
  );
  const [argv, stdin] = await withPrompt(job, s.words);
  const more: [string, string][] = [
    ["HMU_LEAD_RESULT", result],
    ["HMU_RUN_DECISION", result],
    ["HMU_LEAD_DATA", data],
    [RERUN_ENV, rerunFile],
  ];
  const follow = job.continues(argv) ? s.follow : undefined;
  return [await job.agent(argv, tree, stdin, runLimitMs(job.cfg, h), more, follow), s];
}

/**
 * The end `{decision}` of lead Run `job` after its agent (`ran`, with session
 * `s`; neither when the agent ran before this worker took the Run), read from
 * its scope pinned as `open`. A refused result throws an Error with the public
 * refusal (the raw result is kept here).
 */
function leadEnd(
  job: Job,
  ran: Done | undefined,
  s: LeadSession | undefined,
  open: Pinned,
): { decision: lead.Decision } {
  if (ran !== undefined && !ran.ok()) throw new Error(ran.why("the lead"));
  const said = ran?.out ?? "";
  try {
    const read = () => readNamed(open, LEAD_RESULT, SHAPE_BYTES);
    return { decision: s !== undefined ? s.result(said) : readDecision(job.handoff, read, said) };
  } catch (e) {
    if (e instanceof Refused) throw new Error(publicRefusal(job.j.state, job.id, e, e.raw));
    throw e;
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
  let m: string | undefined;
  const store = async () => {
    m ??= await useStore(git, job.cfg, job.j.state, name);
    return m;
  };
  const run = runDir(job.j.state, name, job.id);
  let s: LeadSession | undefined;
  // A handed-over or preserved Run goes on in its own scope: see runner-plan-work.ts.
  return planWork(job, planLayout(h, "lead") as PlanLayout, {
    start: async () => {
      const at = await store();
      const head = await git.base(at, url, branch);
      const wanted = str(h, "repo", "base_sha");
      const base = wanted === "" ? head : wanted;
      if (base !== head && !(await git.contains(at, base, head)))
        throw new Error("The base commit of the hand-off is not in the base branch.");
      return base;
    },
    // A copy an earlier attempt left read-only is made writable to be removed,
    // after the scan found no error (a kept folder is not touched).
    restart: () => setReadOnly(join(run, "lead", "tree"), false),
    prepare: async (scope, base) => {
      // The lead reads the files; its folder is no repository, and it cannot write to it.
      // The data files and the decision stay beside it, outside the read-only tree.
      const tree = { dir: join(scope, "tree"), index: indexPath(job.j.state, job.id, "lead") };
      await git.copy(await store(), tree, base);
      mkdirSync(join(scope, "data"));
      writeLeadData(h, join(scope, "data"));
    },
    agent: async (scope, extra, open) => {
      const repeat = await repeatOf(job, git, await store());
      const tree = join(scope, "tree");
      setReadOnly(tree, true);
      const [ran, session] = await leadAgent(
        job,
        tree,
        join(scope, "data"),
        scope,
        open,
        repeat,
        extra,
      );
      s = session;
      return ran;
    },
    finish: async (_scope, ran, _base, open) => leadEnd(job, ran, s, open),
    after: (scope) => setReadOnly(join(scope, "tree"), false),
  });
}
