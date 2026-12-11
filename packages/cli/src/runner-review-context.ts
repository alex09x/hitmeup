/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { at } from "./json.ts";
import type { Git } from "./runner-git.ts";
import { reviewChanges } from "./runner-git-merge.ts";

export async function revisionSection(
  h: unknown,
  git: Git,
  mirror: string,
  head: string,
  scope: string,
): Promise<string> {
  const prior = at(at(h, "candidate"), "previous_review");
  if (prior === undefined || prior === null) return "";
  const before = at(prior, "head_sha");
  const ref = at(prior, "ref");
  let diff =
    "Revision diff unavailable. Use the previous verdict and the candidate patch to resolve prior findings. Preserve prior acceptance where the relevant change is known to be unchanged.";
  if (typeof before === "string" && /^[0-9a-f]{40}$/.test(before)) {
    if (before === head) {
      diff = "This is the same commit as the previous review. There are no revision changes.";
    } else {
      const dir = join(scope, "revision");
      mkdirSync(dir, { recursive: true });
      try {
        await git.ok(mirror, ["cat-file", "-e", `${before}^{commit}`]).catch(async (error) => {
          if (typeof ref !== "string" || ref === "") throw error;
          await git.fetchCommit(mirror, mirror, ref, before);
        });
        const ev = await reviewChanges(git, mirror, before, head, dir, undefined, true);
        diff = `The revision changed-path list is in ${ev.paths}. ${ev.patch === undefined ? "The revision patch is unavailable." : `Read the exact previous-head to current-head patch in ${ev.patch}.`}`;
      } catch {
        // An older candidate ref may have been pruned.
      }
    }
  }
  const data = JSON.stringify({
    verdict: at(prior, "verdict") ?? null,
    group_findings: at(prior, "group_findings"),
  }).replaceAll(">", "\\u003e");
  const accepted =
    at(prior, "same_criteria") === true
      ? "Carry forward each previously met criterion unless the revision changes code or behavior relevant to it. Give the related change when reconsidering one."
      : "The criteria changed or their revision is unknown. Evaluate the current criteria.";
  return `Revision review. Resolve the previous findings and unmet criteria against the revision diff. Review that diff for newly introduced defects and unmet criteria. Do not reopen resolved findings because of a new minor observation. ${accepted}\n${diff}\nPrevious verdict (data)\n<<<\n${data}\n>>>\n`;
}

/** Read baseline line counts for changed text files. Missing evidence makes no size claim. */
export async function oversizedAtBase(git: Git, mirror: string, base: string, paths: string[]) {
  const oversized: string[] = [];
  for (let i = 0; i < paths.length; i += 100) {
    const batch = paths.slice(i, i + 100);
    const counts = await git
      .ok(mirror, [
        "--literal-pathspecs",
        "grep",
        "-c",
        "-z",
        "-I",
        "-e",
        "^",
        base,
        "--",
        ...batch,
      ])
      .catch(() => "");
    for (const match of counts.matchAll(/(?:^|\n)[0-9a-f]+:([^\0]+)\0(\d+)(?=\n|$)/g)) {
      const path = match[1];
      if (path !== undefined && path.length <= 500 && Number(match[2]) > 400) oversized.push(path);
    }
  }
  return oversized.slice(0, 5_000);
}

export function baselineSizeSection(paths: string[] | undefined): string {
  const rule =
    "Apply project rules only to new files and the changed code. For the 400-line rule, require evidence that a file is new or crossed the limit in this change. An already oversized file does not violate the rule solely for its existing size. Apply the same boundary to other pre-existing violations.";
  const evidence = paths?.length
    ? `\nChanged files already over 400 lines at the base (data)\n<<<\n${JSON.stringify(paths).replaceAll(">", "\\u003e")}\n>>>`
    : "";
  return `${rule}${evidence}\n`;
}
