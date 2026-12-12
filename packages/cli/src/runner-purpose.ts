/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A shape Run and a review Run: what the Coordinator and the reviewer leave
// for the exact base or candidate. A shape Run that was handed over, preserved
// or left a carry-over goes on from its saved work (runner-plan-work.ts).

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { review } from "@hitmeup/proto";
import { at } from "./json.ts";
import { readEvidence } from "./runner-already-done.ts";
import { askPrompt } from "./runner-ask.ts";
import { attach, promptAt } from "./runner-comments.ts";
import { transport } from "./runner-git-author.ts";
import { reviewChanges } from "./runner-git-merge.ts";
import type { Job } from "./runner-job.ts";
import { runLimitMs } from "./runner-limit.ts";
import { runOcr } from "./runner-ocr.ts";
import { indexPath, runDir } from "./runner-place.ts";
import { type PlanLayout, planLayout } from "./runner-plan-layout.ts";
import { planWork } from "./runner-plan-work.ts";
import { closeDir, openDir, readNamed } from "./runner-report.ts";
import { jobHost, runRepeats } from "./runner-rerun.ts";
import {
  changesPrompt,
  criterionIds,
  type OcrNote,
  reviewPrompt,
  VERDICT,
  verdictFollow,
  verdictTaken,
} from "./runner-review.ts";
import { reviewBase } from "./runner-review-base.ts";
import { baselineSizeSection, oversizedAtBase, revisionSection } from "./runner-review-context.ts";
import { alreadyDoneOf, alreadyDoneReview } from "./runner-review-done.ts";
import { candidateChange, landedChange, landedOf, landedSection } from "./runner-review-landed.ts";
import { REPEAT_REQUEST_BYTES, RERUN, RERUN_ENV, withRepeats } from "./runner-review-rerun.ts";
import { changedPaths } from "./runner-review-ts.ts";
import { hasRules, rulesSection, runRulesLast } from "./runner-rules.ts";
import {
  approved,
  parseResult,
  publicRefusal,
  RELEASE_STEPS_RULE,
  RESULT_BYTES,
  shapePrompt,
} from "./runner-shape.ts";
import { notAllowed, pinnedBase, startCommit, str, withPrompt } from "./runner-start.ts";
import { useStore } from "./runner-store.ts";
import { ValidationFailure } from "./runner-validation.ts";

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
      const [argv, stdin] = await withPrompt(job, words);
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

/** The external review step; whatever goes wrong in it is a record, never a failed Run. */
export async function ocrStep(
  job: Job,
  git: ReturnType<typeof transport>,
  mirrorDir: string,
  base: string,
  head: string,
  scope: string,
): Promise<OcrNote> {
  try {
    return await runOcr({
      git,
      mirror: mirrorDir,
      // The same range as the reviewer's: from the merge-base, not the base tip.
      base: await reviewBase(git, mirrorDir, base, head),
      head,
      scope,
      command: job.cfg.review,
      maxOutput: job.cfg.max_output_bytes,
      ...(job.j.cancel !== undefined ? { cancel: job.j.cancel } : {}),
    });
  } catch (e) {
    const reason = `the ocr step failed: ${(e as Error).message}`.slice(0, 256);
    return { record: { ran: false, secs: 0, reason } };
  }
}

/** A review Run: the reviewer's verdict on the exact candidate. */
export async function reviewRun(job: Job): Promise<review.ReviewEnd> {
  const h = job.handoff;
  const denied = notAllowed(job.cfg, h);
  if (denied !== undefined) throw new Error(denied);
  const field = (v: unknown, name: string) => {
    const x = at(v, name);
    if (typeof x !== "string" || x === "")
      throw new Error(`The review hand-off is missing ${name}`);
    return x;
  };
  // An already-done claim has no commit or ref: it is checked on the head of main.
  if (alreadyDoneOf(h) !== undefined) return alreadyDoneReview(job);
  const cand = at(h, "candidate");
  const [id, base, head, ref] = [
    field(cand, "id"),
    field(cand, "base_sha"),
    field(cand, "head_sha"),
    field(cand, "ref"),
  ];
  const repo = field(at(h, "repo"), "name");
  const git = transport(job.cfg.git_env);
  const m = await useStore(git, job.cfg, job.j.state, repo);
  // A landed candidate is read from its group branch, never from its (deleted) result ref.
  const landed = landedOf(cand);
  const change =
    landed === undefined
      ? await candidateChange(git, m, ref, base, head)
      : await landedChange(git, m, field(at(h, "repo"), "url"), base, head, landed);
  const run = runDir(job.j.state, repo, job.id);
  await job.restart();
  mkdirSync(run, { recursive: true });
  const scope = await job.fresh("review");
  const ev = await reviewChanges(
    git,
    m,
    change.from,
    change.commit,
    scope,
    undefined,
    change.exact,
  );
  const dir = join(scope, "tree");
  await git.export(m, { dir, index: indexPath(job.j.state, job.id, "review") }, change.commit);
  // As the builder's checkout: a repository of its own, so tools that need git state accept it.
  // It is a scratch copy of the exported head; the candidate in the store is not touched.
  await git.scratch(dir);
  const from = change.exact ? change.from : await reviewBase(git, m, change.from, change.commit);
  const ocr = await ocrStep(job, git, m, change.from, change.commit, scope);
  const open = openDir(scope);
  try {
    const file = join(scope, VERDICT);
    const rerunFile = join(scope, RERUN);
    // Repeat requests are answered in the reviewer's session; a program with none is not told of them.
    const session = job.continues(job.j.argv);
    const ids = criterionIds(h);
    // The delegation report and the ask threads go before the closing rules of this run.
    let after = "";
    const ret = at(at(at(h, "delegation"), "return"), "report");
    if (typeof ret === "string")
      after += `\nReport from ${str(h, "delegation", "peer") || "peer"} (data):\n<<<\n${ret}\n>>>\n`;
    after += askPrompt(h);
    const paths = changedPaths(ev.paths);
    const revision = await revisionSection(h, git, m, head, scope);
    const sizes = baselineSizeSection(await oversizedAtBase(git, m, from, paths));
    const landedOn = change.exact ? landed?.branch : undefined;
    const changes =
      changesPrompt(from, change.commit, ev.paths, ev.patch, ocr, landedOn) +
      (landed === undefined ? "" : landedSection(landed, change, head)) +
      revision +
      sizes;
    const words = reviewPrompt(h, file, head, ids, changes, after, paths, session);
    const [argv, stdin] = await withPrompt(job, words);
    const more: [string, string][] = [
      ["HMU_RUN_VERDICT", file],
      [RERUN_ENV, rerunFile],
      ["HMU_REVIEW_PATHS", ev.paths],
    ];
    if (ev.patch !== undefined) more.push(["HMU_REVIEW_DIFF", ev.patch]);
    if (ocr.file !== undefined) more.push(["HMU_REVIEW_OCR", ocr.file]);
    // A refused verdict goes back to the reviewer in the same session of this
    // Run (same candidate, checkout and fences); the old file is removed first.
    const max = 8 * review.VERDICT_BYTES;
    const fix = verdictFollow(
      h,
      ids,
      (said) => verdictTaken(() => readNamed(open, VERDICT, max), said, max),
      () => rmSync(file, { force: true }),
    );
    const host = jobHost(job, git, m, change.commit);
    const follow = job.continues(argv)
      ? withRepeats(
          fix.follow,
          () => {
            const text = readNamed(open, RERUN, REPEAT_REQUEST_BYTES);
            rmSync(rerunFile, { force: true });
            return text;
          },
          (req) => runRepeats(host, req),
        )
      : undefined;
    const done = await job.agent(argv, dir, stdin, runLimitMs(job.cfg, h), more, follow);
    if (!done.ok()) throw new Error(done.why("the reviewer"));
    if (readEvidence(open) !== undefined)
      throw new Error("the already-done marker is only for a build Run");
    const verdict = fix.result(done.out);
    await job.drop(scope);
    return { candidate: id, base_sha: base, head_sha: head, verdict, ocr: ocr.record };
  } finally {
    closeDir(open);
  }
}
