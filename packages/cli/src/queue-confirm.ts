/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Queue's step for an accepted already-done candidate: it has no commit, so
// nothing is merged, checked, pushed or opened. Inside the claim of the entry
// (the one claim that serialises every landing of the repository, held by the
// Queue worker that also holds the state lock) the Queue fetches main and
// compares it with the candidate's head. Equal: the confirm names that head.
// Different: main moved, and the main-moved end sends the Ticket back to Review.
// No landing can fall between the fetch and the end sent here.

import type { Stop } from "./host-stop.ts";
import { at } from "./json.ts";
import { field, git_, noWord } from "./queue-job.ts";
import type { RunnerConfig } from "./runner-config.ts";
import { transport } from "./runner-git-author.ts";
import { useStore } from "./runner-store.ts";
import type { Watch } from "./runner-watch.ts";

type Obj = Record<string, unknown>;

/** Whether entry `q` is an accepted already-done candidate (its hand-off says so). */
export const isAlreadyDone = (q: Obj): boolean => at(at(q, "source"), "already_done") !== undefined;

/**
 * The end to send for already-done entry `q`: `confirm` when main is at the
 * candidate's head, else `main_moved` with the main head just fetched. Only
 * reads: no branch, commit, merge, push or PR is made.
 */
export async function confirmEnd(state: string, cfg: RunnerConfig, q: Obj): Promise<Obj> {
  const repo = at(q, "repo");
  const [url, branch, name] = [field(repo, "url"), field(repo, "base"), field(repo, "name")];
  const head = field(at(q, "source"), "head");
  const git = transport(cfg.git_env);
  const m = await git_(useStore(git, cfg, state, name));
  const main = await git_(git.base(m, url, branch));
  return main === head
    ? { action: "confirm", head_sha: head }
    : { action: "main_moved", base: main };
}

/**
 * `confirmEnd` under the entry's lease (`watch`): the end to send, or undefined
 * when the Queue was stopped first (nothing is sent; the claim is kept). A
 * lease that ran out before Git answered throws: the end is not sent on a
 * claim that may be someone else's.
 */
export async function confirmUnderLease(
  w: { state: string; cfg: RunnerConfig; stop: Stop },
  q: Obj,
  watch: Watch,
): Promise<Obj | undefined> {
  const ended = confirmEnd(w.state, w.cfg, q).then((v) => ({ done: v }));
  const r = await Promise.race([
    ended,
    w.stop.halted(),
    Bun.sleep(Math.max(watch.deadline - performance.now(), 0)).then(() => "late" as const),
  ]);
  if (r === "stop" || r === "preserve") {
    // A fetch begun ends before the claim is left as it is.
    await Promise.race([ended.catch(() => undefined), Bun.sleep(10_000)]);
    return undefined;
  }
  if (r === "late") throw noWord("The Queue lease ran out before Git answered.");
  return r.done;
}
