/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The wait for the GitHub checks of one landing commit (no Rust counterpart),
// shared by the single landing (queue-green.ts) and the batch landing
// (queue-batch-green.ts). The checks of that exact commit are polled; the
// first red gets the one rerun of the failed jobs of that commit (queue-rerun.ts
// keeps it on this machine), and a green after that rerun reports the tests
// that failed as flaky, once. GitHub answers that are worth asking again for
// are asked again; the caller's own look (`poll`) runs before every poll and
// may end the wait (a stop, a moved base, a shorter batch).

import type { Env } from "./env.ts";
import { fail } from "./failure.ts";
import { type Github, GithubError } from "./github.ts";
import type { GithubActions } from "./github-actions.ts";
import { line } from "./msgfmt.ts";
import { noWord } from "./queue-job.ts";
import {
  batchesOfFlakyChecks,
  keepRerun,
  recoverRerun,
  rerunProgress,
  startRerun,
} from "./queue-rerun.ts";

type Obj = Record<string, unknown>;

/** How often the checks are asked about, and how many answers in a row may fail. */
const POLL_MS = 15_000;
const MAX_ERRORS = 20;

/** Whether a GitHub answer is worth asking again for: not a refusal of this machine's login or request. */
export function transient(e: GithubError): boolean {
  if (/no GitHub login/.test(e.message)) return false;
  return e.status === undefined || e.status >= 500 || e.status === 429 || e.status === 403;
}

/** What the wait needs from its worker. */
export interface ChecksIo {
  env: Env;
  state: string;
  say(text: string): void;
  /** Report the tests that failed and then passed on the one rerun (the server marks them flaky). */
  flaky(body: Obj): Promise<Obj>;
  stopped: Promise<unknown>;
}

/** The commit whose checks are awaited, and what names it in messages and in the flaky report. */
export interface ChecksOf {
  client: Github;
  actions: GithubActions;
  /** The base branch, whose required checks count. */
  base: string;
  head: string;
  /** The Ticket named in messages and in the flaky report. */
  ticket: string;
  /** The repository's name in the project. */
  repo: string;
  prUrl: string;
}

/** How a wait ended: the checks' verdict, a stop, or the caller's own look (`poll`). */
export type Checked<T> =
  | { kind: "green" }
  | { kind: "red"; failing: string[] }
  | { kind: "stopped" }
  | { kind: "ended"; value: T };

/** The reason a Ticket returns with when the checks of `head` failed. */
export const checksWhy = (failing: string[], head: string): string =>
  line(
    `GitHub check${failing.length === 1 ? "" : "s"} failed on ${head.slice(0, 12)}: ${failing.join(", ")}`,
    600,
  );

/**
 * Wait for the checks of `c.head`. `poll` runs before every look at the
 * checks: "stopped" ends the wait as stopped, any other value ends it with
 * that value, undefined lets the wait go on. Red is red only after the one
 * rerun of the commit's failed jobs (or when nothing could be rerun).
 */
export async function waitChecks<T>(
  io: ChecksIo,
  c: ChecksOf,
  poll: () => Promise<T | "stopped" | undefined>,
): Promise<Checked<T>> {
  let required: string[] | undefined;
  let errors = 0;
  const pollMs = Number(io.env.var("HMU_QUEUE_POLL_MS")) || POLL_MS;
  for (;;) {
    const ended = await poll();
    if (ended === "stopped") return { kind: "stopped" };
    if (ended !== undefined) return { kind: "ended", value: ended };
    try {
      required ??= (await c.client.branchRules(c.base)).requiredChecks;
      let st = await c.client.checkState(c.head, required);
      if (st.state === "red") {
        // The first red of a commit: only its failed jobs are rerun, once, and the wait goes on.
        // No record, but GitHub shows attempt 2: the rerun was asked before (the record was lost).
        const prior = await recoverRerun(c.actions, io.state, c.head);
        const rec = prior ?? (await startRerun(c.actions, io.state, c.head));
        // Failed again after the finished rerun (or nothing to rerun): red.
        let how: "asked" | "waiting" | "settled" = "settled";
        if (rec !== undefined)
          how = prior === undefined ? "asked" : await rerunProgress(c.actions, io.state, rec);
        // The checks read before the rerun was seen finished may still be the first
        // attempt's: once it has finished, they are read again and that answer counts.
        if (how === "settled" && prior !== undefined)
          st = await c.client.checkState(c.head, required);
        if (how === "settled" && st.state === "red") return { kind: "red", failing: st.failing };
        if (how === "asked") {
          io.say(
            `${c.ticket}: ${st.failing.join(", ")} failed on ${c.head.slice(0, 12)}; rerunning only the failed jobs once`,
          );
          if (io.env.var("HMU_QUEUE_ENDS_AFTER_RERUN") !== undefined)
            throw fail("client.test", "ended after the rerun");
        }
      }
      if (st.state === "green") {
        // Green after the one rerun: what failed first is flaky.
        await flaky(io, c);
        return { kind: "green" };
      }
      // Only a poll that got all the way to its final check state counts as answered.
      errors = 0;
    } catch (e) {
      if (!(e instanceof GithubError) || !transient(e)) throw noWord((e as Error).message);
      if (++errors > MAX_ERRORS) throw noWord(`GitHub did not answer: ${e.message}`);
      io.say(`${c.ticket}: GitHub gave no answer (${line(e.message, 200)}); asking again`);
    }
    const waited = await Promise.race([
      io.env.sleep(pollMs).then(() => false),
      io.stopped.then(() => true),
    ]);
    if (waited) return { kind: "stopped" };
  }
}

/**
 * The commit's checks are green. When its failed jobs were rerun first, the
 * tests that failed are reported flaky, once: the record on this machine says
 * so, and a report that did not get through is made again by the next pass.
 */
async function flaky(io: ChecksIo, c: ChecksOf): Promise<void> {
  // A lost record is rebuilt from GitHub's run attempt; the rerun is never asked again.
  const rec = await recoverRerun(c.actions, io.state, c.head);
  if (rec === undefined || rec.sent >= rec.tests.length) return;
  for (const tests of batchesOfFlakyChecks(rec)) {
    try {
      await io.flaky({ repo: c.repo, ticket: c.ticket, pr_url: c.prUrl, tests });
    } catch (e) {
      throw noWord(`The flaky tests could not be reported: ${(e as Error).message}`);
    }
    rec.sent += tests.length;
    keepRerun(io.state, rec);
  }
  io.say(`${c.ticket}: passed on the rerun; flaky: ${rec.tests.map((t) => t.name).join(", ")}`);
}
