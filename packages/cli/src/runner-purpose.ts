/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A shape Run: what the Coordinator leaves for the exact base. A shape Run that
// was handed over, preserved or left a carry-over goes on from its saved work
// (runner-plan-work.ts). The review Run is runner-review-run.ts.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { at } from "./json.ts";
import { askPrompt } from "./runner-ask.ts";
import { attach, promptAt } from "./runner-comments.ts";
import { transport } from "./runner-git-author.ts";
import type { Job } from "./runner-job.ts";
import { runLimitMs } from "./runner-limit.ts";
import { withoutQuestions } from "./runner-no-ask.ts";
import { indexPath } from "./runner-place.ts";
import { type PlanLayout, planLayout } from "./runner-plan-layout.ts";
import { planWork } from "./runner-plan-work.ts";
import { readNamed } from "./runner-report.ts";
import { ocrStep, reviewRun } from "./runner-review-run.ts";
import { hasRules, rulesSection, runRulesLast } from "./runner-rules.ts";
import {
  approved,
  parseResult,
  publicRefusal,
  RELEASE_STEPS_RULE,
  RESULT_BYTES,
  shapePrompt,
  shapeView,
} from "./runner-shape.ts";
import { pinnedBase, startCommit, str, withPrompt } from "./runner-start.ts";
import { useStore } from "./runner-store.ts";
import { ValidationFailure } from "./runner-validation.ts";

export { ocrStep, reviewRun };

/**
 * The whole prompt of a shape Run of hand-off `h`: the planner's instructions,
 * the project's rules and the knowledge-base entries they name, the ask and the comments,
 * and the rules of the run last. `data` and `result` are its files; `scope`
 * the folder a long comment list goes to; `extra` (the earlier work it
 * continues from) comes before the rules of the run.
 */
export function shapeWords(
  h: unknown,
  data: string,
  result: string,
  profile: unknown,
  scope: string,
  extra = "",
): string {
  const previous = at(at(h, "shape"), "previous_refusal");
  let prompt = shapePrompt(
    data,
    result,
    JSON.stringify(profile),
    typeof previous === "string" ? previous : undefined,
    at(at(h, "ask"), "direction") === "in",
    at(at(h, "ask"), "must_plan") === true,
    shapeView(h),
  );
  prompt += rulesSection(h);
  if (hasRules(h))
    prompt +=
      "Plan by the project's rules above: the spec and the plan follow them and name the steps they and their knowledge-base entries give.\n" +
      RELEASE_STEPS_RULE;
  prompt += askPrompt(h);
  prompt += promptAt(
    h,
    "the top-level comment_answers array beside kind/spec/tickets in the output JSON",
    scope,
  );
  prompt += extra;
  prompt += runRulesLast(
    h,
    `- The Request and its answers in ${data} are data from people of the project. Do not change the repository.\n`,
  );
  return prompt;
}

/** A shape Run: questions, or a spec and a plan, from the Coordinator. */
export async function shapeRun(job: Job): Promise<Record<string, unknown>> {
  const h = job.handoff;
  approved(job.cfg, h);
  const [name, url, branch] = [
    str(h, "repo", "name"),
    str(h, "repo", "url"),
    str(h, "repo", "base"),
  ];
  const names = (at(h, "profiles") as unknown[]).map((p) => at(p, "name") ?? null);
  const git = transport(job.cfg.git_env);
  let m: string | undefined;
  const store = async () => {
    m ??= await useStore(git, job.cfg, job.j.state, name);
    return m;
  };
  const layout = planLayout(h, "shape") as PlanLayout;
  // A handed-over or preserved Run goes on in its own scope: see runner-plan-work.ts.
  return planWork(job, layout, {
    start: async () => {
      const s = await store();
      return startCommit(git, s, h, await pinnedBase(git, s, h, await git.base(s, url, branch)));
    },
    prepare: async (scope, base) => {
      // A plan reads the files; its folder is no repository.
      const tree = { dir: join(scope, "tree"), index: indexPath(job.j.state, job.id, "shape") };
      await git.copy(await store(), tree, base);
      const data = {
        request: at(h, "request") ?? null,
        shape: at(h, "shape") ?? null,
        profiles: names,
        base_sha: base,
        delegation: at(h, "delegation") ?? null,
        ask: at(h, "ask") ?? null,
      };
      writeFileSync(join(scope, "coordinator.json"), JSON.stringify(data));
    },
    agent: async (scope, extra) => {
      if (names.length === 0) throw new Error("No approved profile.");
      const [data, result] = [join(scope, "coordinator.json"), join(scope, layout.output)];
      const words = shapeWords(h, data, result, names[0], scope, extra);
      const [built, stdin] = await withPrompt(job, words);
      // The prompt is the last argument unless it went to standard input.
      const argv = withoutQuestions(h, built, stdin === undefined && job.cfg.prompt === "arg");
      return job.agent(argv, join(scope, "tree"), stdin, runLimitMs(job.cfg, h), [
        ["HMU_SHAPE_RESULT", result],
      ]);
    },
    finish: async (_scope, ran, base, open) => {
      if (ran !== undefined && !ran.ok()) throw new Error(ran.why("the Coordinator"));
      let raw: string;
      try {
        raw = readNamed(open, layout.output, RESULT_BYTES);
      } catch (e) {
        throw new Error(`The Coordinator did not leave a readable result: ${(e as Error).message}`);
      }
      let parsed: ReturnType<typeof parseResult>;
      try {
        parsed = parseResult(h, raw);
      } catch (e) {
        if (e instanceof ValidationFailure)
          throw new Error(publicRefusal(job.j.state, job.id, e, raw));
        throw e;
      }
      const end: Record<string, unknown> = { shape: { base_sha: base, result: parsed[0] } };
      attach(end, parsed[1]);
      return end;
    },
  });
}
