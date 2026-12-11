/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Build, Lead, Shape or Review start over an old Run folder, for
// runner-end-every-kind.test.ts: the folder is made before the start, and the
// start's error (if any) and its Run log are returned.

import { join } from "node:path";
import { build } from "../src/runner-build.ts";
import type { EndCommandOptions } from "../src/runner-end-command.ts";
import { transport } from "../src/runner-git-author.ts";
import { Job } from "../src/runner-job.ts";
import { leadRun } from "../src/runner-lead.ts";
import { clean, runDir } from "../src/runner-place.ts";
import { reviewRun, shapeRun } from "../src/runner-purpose.ts";
import { next } from "./runner-end-fake-support.ts";
import { cfgFor, ENV, handoffOf, head, root, url } from "./runner-end-kinds-support.ts";
import { LEAD_RUN, leadHandoff } from "./runner-lead-support.ts";

export type Start = { name: string; id: string; scope: string };

/** The starts that remove or recreate the Run folder, with the scope each makes. */
export const STARTS: Start[] = [
  { name: "build", id: "B9", scope: "agent" },
  { name: "lead", id: LEAD_RUN, scope: "lead" },
  { name: "shape", id: "S9", scope: "shape" },
  { name: "review", id: "V9", scope: "review" },
];

const never = new Promise<string>(() => {});

/** Start `s` over a Run folder `prepare` made; the error it threw, if any, and a final cleanup. */
export async function startOver(
  s: Start,
  end: EndCommandOptions,
  prepare: (dir: string, state: string) => void,
) {
  const state = join(root, `state-start${next()}`);
  const checks = [["true"]];
  const cfg = cfgFor(["sh", "-c", "cat > /dev/null; true"], checks);
  const handoff =
    s.name === "lead"
      ? leadHandoff({ repo: { name: "web", url, base: "main", base_sha: head } })
      : handoffOf(s.id, s.name === "build" ? "build" : s.name, checks);
  const job = new Job({
    cfg,
    state,
    addr: "shop/agent",
    handoff,
    argv: cfg.command,
    managed: false,
    cancel: never,
    end,
  });
  const dir = runDir(state, "web", s.id);
  prepare(dir, state);
  const go = { build, lead: leadRun, shape: shapeRun, review: reviewRun }[
    s.name as "build" | "lead" | "shape" | "review"
  ];
  let threw: string | undefined;
  try {
    const result = await go(job);
    // A build reports its failure in its result.
    if (Array.isArray(result)) threw = (result[0] as { failed?: string }).failed;
  } catch (e) {
    threw = (e as Error).message;
  }
  return {
    state,
    dir,
    threw,
    final: () => clean(transport(ENV), cfg, state, handoff, end),
  };
}
