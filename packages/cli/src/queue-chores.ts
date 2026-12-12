/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue worker's chores around its landings (crates/hmu/src/queue.rs):
// the branches of the groups that started, the end steps of the groups, and
// the cleaning of the Run branches of closed Requests. A chore that could not
// be done now is tried again in the next pass; it never fails a landing.

import type { Env } from "./env.ts";
import type { Failure } from "./failure.ts";
import type { Stop } from "./host-stop.ts";
import { line } from "./msgfmt.ts";
import { makeBranches } from "./queue-branches.ts";
import { runEnd } from "./queue-end-io.ts";
import { newTally, pruneClosed, pruneGithub, tallyLine } from "./queue-prune.ts";
import type { RunnerConfig } from "./runner-config.ts";

type Obj = Record<string, unknown>;

/** What the chores need of the Queue worker. */
export interface ChoreWorker {
  readonly env: Env;
  readonly cfg: RunnerConfig;
  readonly state: string;
  readonly repo: string;
  readonly root: string;
  readonly stop: Stop;
  say(t: string): void;
  post(path: string, body: unknown): Promise<Obj>;
}

/** Run `chore`; its failure is said with `what` (a test end is not hidden). */
async function softly(w: ChoreWorker, what: string, chore: () => Promise<unknown>): Promise<void> {
  try {
    await chore();
  } catch (e) {
    const f = e as Failure;
    if (f.errorCode === "client.test") throw e;
    w.say(`${what} ${line(f.message ?? String(e), 600)}`);
  }
}

/**
 * Make the branch of each group that started and has none, from the base as
 * it is now. A branch that could not be made now is tried again in the next
 * pass; it does not hold back the entries of other groups or of none.
 */
export const groupBranches = (w: ChoreWorker): Promise<void> =>
  softly(w, "Group branches wait.", () =>
    makeBranches({
      cfg: w.cfg,
      state: w.state,
      repo: w.repo,
      root: w.root,
      call: (path, body) => w.post(path, body),
      say: (t) => w.say(t),
    }),
  );

/** The next step of the end of each group of the repository; a step that could not be done now is tried again in the next pass. */
export const groupEnds = (w: ChoreWorker): Promise<void> =>
  softly(w, "Group end steps wait.", () =>
    runEnd({
      env: w.env,
      cfg: w.cfg,
      state: w.state,
      repo: w.repo,
      call: (path, body) => w.post(`${w.root}${path}`, body),
      say: (t) => w.say(t),
    }),
  );

const pruning = (w: ChoreWorker) => ({
  cfg: w.cfg,
  state: w.state,
  repo: w.repo,
  root: w.root,
  call: (path: string, body: unknown) => w.post(path, body),
  say: (t: string) => w.say(t),
  pulls: pruneGithub(w.env, w.cfg, w.repo),
});

/** Delete the Run branches of closed Requests; it never fails a pass, and a branch that stays is tried again in the next one. */
export async function pruneRuns(w: ChoreWorker): Promise<void> {
  if (w.stop.isHalted || w.env.var("HMU_WORKER_RECOVER_ONLY") === "1") return;
  await softly(w, "Run branch cleaning waits.", () => pruneClosed(pruning(w)));
}

/** The one-off cleanup: one pass over the closed Requests; its failures are not hidden. */
export async function pruneRunsOnce(w: ChoreWorker): Promise<void> {
  const tally = newTally();
  await pruneClosed({ ...pruning(w), tally });
  w.say(tallyLine(tally));
}
