/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Queue job (`prepare`) over a candidate that meets a base that moved, with an
// end-of-run setting, for runner-end-every-kind.test.ts.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prepare } from "../src/queue-job.ts";
import type { EndCommandOptions } from "../src/runner-end-command.ts";
import { runDir } from "../src/runner-place.ts";
import { base, cfgFor, OWNER, root, sh, url } from "./runner-end-kinds-support.ts";

let candidate: Promise<string> | undefined;

/** A commit on `base` that is not on main (main is one commit ahead): pushed to the origin once. */
function candidateHead(): Promise<string> {
  candidate ??= (async () => {
    const seed = join(root, "queue-seed");
    mkdirSync(seed);
    await sh(root, ["clone", "--quiet", "--", url, seed]);
    await sh(seed, ["checkout", "--quiet", "-b", "cand", base]);
    writeFileSync(join(seed, "cand.html"), "<h1>cand</h1>\n");
    await sh(seed, ["add", "--all"]);
    await sh(seed, ["commit", "--quiet", "-m", "The page", "-m", "Ticket: web#1"]);
    await sh(seed, ["push", "--quiet", "--", url, "HEAD:refs/heads/hmu/web-1/queue-fixture"]);
    return sh(seed, ["rev-parse", "HEAD"]);
  })();
  return candidate;
}

/** The id of the Queue entry of the Run, and so of its work folder. */
export const ENTRY = 7;

/** What a Queue job returned or threw, and where its work folder was. */
export type QueueRan = { dir: string; outcome: unknown; threw: string | undefined };

/** The work folder of the Queue Run in `state`. */
export const queueDir = (state: string) => runDir(state, "web", `queue-${ENTRY}`);

/** One Queue job in `state`; the checks pass when `ok`, else the first fails. */
export async function queueJob(
  state: string,
  ok: boolean,
  end: EndCommandOptions,
  say: (t: string) => void = () => {},
): Promise<QueueRan> {
  const head = await candidateHead();
  const checks = ok ? [["true"]] : [["sh", "-c", "exit 4"]];
  const profile = { name: "web", rev: 1, repo: "web", checks, timeout_s: 60 };
  const q = {
    id: ENTRY,
    fence: 3,
    name: "web#1",
    title: "The page",
    ticket_id: "01HZTICKET0000000000000000",
    phase: "checking",
    author: OWNER,
    repo: { name: "web", url, base: "main" },
    profile,
    source: { base, head, ref: "refs/heads/hmu/web-1/queue-fixture", conflicts: [] },
  };
  const cfg = cfgFor(["true"], checks);
  try {
    const outcome = await prepare(
      state,
      cfg,
      "shop/lander",
      q,
      new Promise<string>(() => {}),
      say,
      end,
    );
    return { dir: queueDir(state), outcome, threw: undefined };
  } catch (e) {
    return { dir: queueDir(state), outcome: undefined, threw: (e as Error).message };
  }
}
