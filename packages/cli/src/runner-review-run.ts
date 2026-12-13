/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Ticket review Run (crates/hmu/src/runner_review.rs): the reviewer's
// verdict on the exact candidate, or on the head of main for an already-done
// claim (runner-review-done.ts). It works in its scope folder `review/` of the
// Run folder (runner-plan-work.ts), so a review that was handed over, preserved
// or left a carry-over goes on from its saved work. What the reviewer gets
// before it starts (the changed paths, the patch, the ocr output, the checkout)
// is made once, when the scope is made, with a context file that says what was
// reviewed: a Run that adopts the reviewer, or goes on in its folder, reads the
// verdict and sends its end without making any of it again. The start of a
// Ticket review is the commit its checkout is made of.

import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { review } from "@hitmeup/proto";
import { z } from "zod";
import { at } from "./json.ts";
import { readEvidence } from "./runner-already-done.ts";
import { askPrompt } from "./runner-ask.ts";
import type { Done } from "./runner-exec.ts";
import { transport } from "./runner-git-author.ts";
import { reviewChanges } from "./runner-git-merge.ts";
import { InfrastructureFailure, infrastructureReason } from "./runner-infrastructure.ts";
import type { Job } from "./runner-job.ts";
import { runLimitMs } from "./runner-limit.ts";
import { OCR_FILE, runOcr } from "./runner-ocr.ts";
import { indexPath } from "./runner-place.ts";
import { type PlanLayout, planLayout } from "./runner-plan-layout.ts";
import { type PlanSteps, planWork } from "./runner-plan-work.ts";
import { startOf } from "./runner-recover.ts";
import { type Pinned, readNamed } from "./runner-report.ts";
import { jobHost, runRepeats } from "./runner-rerun.ts";
import {
  changesPrompt,
  criterionIds,
  type OcrNote,
  reviewPrompt,
  VERDICT,
  type VerdictFollow,
  verdictFollow,
  verdictTaken,
} from "./runner-review.ts";
import { reviewBase } from "./runner-review-base.ts";
import { baselineSizeSection, oversizedAtBase, revisionSection } from "./runner-review-context.ts";
import { alreadyDoneOf, alreadyDonePrompt } from "./runner-review-done.ts";
import { dropKept, keepVerdict, keptVerdict } from "./runner-review-kept.ts";
import {
  candidateChange,
  landedChange,
  landedOf,
  landedSection,
  type ReviewedChange,
} from "./runner-review-landed.ts";
import { REPEAT_REQUEST_BYTES, RERUN, RERUN_ENV, withRepeats } from "./runner-review-rerun.ts";
import { changedPaths } from "./runner-review-ts.ts";
import { notAllowed, startBranch, str, withPrompt } from "./runner-start.ts";
import { useStore } from "./runner-store.ts";

/** The file of a review scope that says what was reviewed. */
export const REVIEW_CONTEXT = "review-context.json";

/** What the scope of a Ticket review was made for: the change, its diff files (names in the scope), the ocr record. */
const ReviewContext = z.object({
  change: z.object({
    commit: z.string(),
    from: z.string(),
    exact: z.boolean(),
    landed: z.object({ tip: z.string(), via: z.enum(["candidate", "landing"]) }).optional(),
  }),
  /** Where the reviewer's diff starts. */
  from: z.string(),
  paths: z.string(),
  patch: z.string().nullable(),
  ocr: review.ReviewOcr,
  ocr_file: z.boolean(),
});
type ReviewContext = Omit<z.infer<typeof ReviewContext>, "change"> & { change: ReviewedChange };

/** What scope `scope` of a Ticket review was made for; throws when the file is missing or unreadable. */
function readContext(scope: string): ReviewContext {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(scope, REVIEW_CONTEXT), "utf8"));
  } catch (e) {
    throw new Error(`the review folder does not say what was reviewed: ${(e as Error).message}`);
  }
  const parsed = ReviewContext.safeParse(raw);
  if (!parsed.success) throw new Error("the review folder does not say what was reviewed");
  const { landed, ...change } = parsed.data.change;
  return { ...parsed.data, change: landed === undefined ? change : { ...change, landed } };
}

/** Record an ordinary external review failure. Machine interruptions end the Run. */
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
    const machine = infrastructureReason(e);
    if (machine !== undefined) throw new InfrastructureFailure(machine);
    const reason = `the ocr step failed: ${(e as Error).message}`.slice(0, 256);
    return { record: { ran: false, secs: 0, reason } };
  }
}

/** A hand-off field that must be a non-empty text. */
function field(v: unknown, name: string): string {
  const x = at(v, name);
  if (typeof x !== "string" || x === "") throw new Error(`The review hand-off is missing ${name}`);
  return x;
}

/** The verdict of the reviewer of hand-off `h`: its file in the scope pinned as `open`, else its last message. */
function verdictOf(h: unknown, open: Pinned, scope: string, keyed = false): VerdictFollow {
  const max = 8 * review.VERDICT_BYTES;
  return verdictFollow(
    h,
    criterionIds(h),
    (said) => verdictTaken(() => readNamed(open, VERDICT, max), said, max),
    () => rmSync(join(scope, VERDICT), { force: true }),
    keyed,
  );
}

/**
 * The verdict of the end of a review Run in scope `scope`, kept by the worker
 * before the end is sent (runner-review-kept.ts): a Run that goes on without a
 * reviewer (`ran` undefined) sends the verdict kept by an earlier end, else the
 * reviewer's file or last message is read.
 */
function verdictAt(
  h: unknown,
  scope: string,
  ran: Done | undefined,
  fix: () => VerdictFollow,
): review.Verdict {
  const verdict =
    (ran === undefined ? keptVerdict(h, scope) : undefined) ?? fix().result(ran?.out ?? "");
  keepVerdict(scope, verdict);
  return verdict;
}

/** A review Run: the reviewer's verdict on the exact candidate. */
export async function reviewRun(job: Job): Promise<review.ReviewEnd> {
  const h = job.handoff;
  const denied = notAllowed(job.cfg, h);
  if (denied !== undefined) throw new Error(denied);
  const layout = planLayout(h, "review") as PlanLayout;
  // An already-done claim has no commit or ref: it is checked on the head of main.
  const steps = alreadyDoneOf(h) !== undefined ? doneSteps(job) : candidateSteps(job);
  return planWork(job, layout, steps);
}

/** The steps of a review of the candidate the hand-off names. */
function candidateSteps(job: Job): PlanSteps<review.ReviewEnd> {
  const h = job.handoff;
  const cand = at(h, "candidate");
  const [id, base, head, ref] = [
    field(cand, "id"),
    field(cand, "base_sha"),
    field(cand, "head_sha"),
    field(cand, "ref"),
  ];
  const repo = field(at(h, "repo"), "name");
  const git = transport(job.cfg.git_env);
  let m: string | undefined;
  const store = async () => {
    m ??= await useStore(git, job.cfg, job.j.state, repo);
    return m;
  };
  // A landed candidate is read from its group branch, never from its (deleted) result ref.
  const landed = landedOf(cand);
  let change: ReviewedChange | undefined;
  let fix: VerdictFollow | undefined;
  return {
    start: async () => {
      const s = await store();
      change =
        landed === undefined
          ? await candidateChange(git, s, ref, base, head)
          : await landedChange(git, s, field(at(h, "repo"), "url"), base, head, landed);
      return change.commit;
    },
    prepare: async (scope) => {
      const s = await store();
      const c = change as ReviewedChange;
      const ev = await reviewChanges(git, s, c.from, c.commit, scope, undefined, c.exact);
      const dir = join(scope, "tree");
      await git.export(s, { dir, index: indexPath(job.j.state, job.id, "review") }, c.commit);
      // As the builder's checkout: a repository of its own, so tools that need git state accept it.
      // It is a scratch copy of the exported head; the candidate in the store is not touched.
      await git.scratch(dir);
      const from = c.exact ? c.from : await reviewBase(git, s, c.from, c.commit);
      const ocr = await ocrStep(job, git, s, c.from, c.commit, scope);
      const context: ReviewContext = {
        change: c,
        from,
        paths: relative(scope, ev.paths),
        patch: ev.patch === undefined ? null : relative(scope, ev.patch),
        ocr: ocr.record,
        ocr_file: ocr.file !== undefined,
      };
      writeFileSync(join(scope, REVIEW_CONTEXT), JSON.stringify(context));
    },
    agent: async (scope, extra, open) => {
      const ctx = readContext(scope);
      const s = await store();
      const c = ctx.change;
      const file = join(scope, VERDICT);
      const rerunFile = join(scope, RERUN);
      // Repeat requests are answered in the reviewer's session; a program with none is not told of them.
      const session = job.continues(job.j.argv);
      const ids = criterionIds(h);
      // The delegation report, the ask threads and the earlier work go before the closing rules of this run.
      let after = "";
      const ret = at(at(at(h, "delegation"), "return"), "report");
      if (typeof ret === "string")
        after += `\nReport from ${str(h, "delegation", "peer") || "peer"} (data):\n<<<\n${ret}\n>>>\n`;
      after += askPrompt(h) + extra;
      const pathsFile = join(scope, ctx.paths);
      const patch = ctx.patch === null ? undefined : join(scope, ctx.patch);
      const ocr: OcrNote = {
        record: ctx.ocr,
        ...(ctx.ocr_file ? { file: join(scope, OCR_FILE) } : {}),
      };
      const paths = changedPaths(pathsFile);
      const revision = await revisionSection(h, git, s, head, scope);
      const sizes = baselineSizeSection(await oversizedAtBase(git, s, ctx.from, paths));
      const landedOn = c.exact ? landed?.branch : undefined;
      const changes =
        changesPrompt(ctx.from, c.commit, pathsFile, patch, ocr, landedOn) +
        (landed === undefined ? "" : landedSection(landed, c, head)) +
        revision +
        sizes;
      const words = reviewPrompt(h, file, head, ids, changes, after, paths, session);
      const [argv, stdin] = await withPrompt(job, words);
      const more: [string, string][] = [
        ["HMU_RUN_VERDICT", file],
        [RERUN_ENV, rerunFile],
        ["HMU_REVIEW_PATHS", pathsFile],
      ];
      if (patch !== undefined) more.push(["HMU_REVIEW_DIFF", patch]);
      if (ocr.file !== undefined) more.push(["HMU_REVIEW_OCR", ocr.file]);
      // A refused verdict goes back to the reviewer in the same session of this
      // Run (same candidate, checkout and fences); the old file is removed first.
      fix = verdictOf(h, open, scope, job.j.key !== undefined);
      dropKept(scope);
      const host = jobHost(job, git, s, c.commit);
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
      return job.agent(argv, join(scope, "tree"), stdin, runLimitMs(job.cfg, h), more, follow);
    },
    finish: async (scope, ran, _start, open) => {
      if (ran !== undefined && !ran.ok()) throw new Error(ran.why("the reviewer"));
      if (readEvidence(open) !== undefined)
        throw new Error("the already-done marker is only for a build Run");
      // A reviewer that ran before this worker took the Run left its verdict in the file.
      const verdict = verdictAt(h, scope, ran, () => fix ?? verdictOf(h, open, scope));
      const ocr = readContext(scope).ocr;
      return { candidate: id, base_sha: base, head_sha: head, verdict, ocr };
    },
  };
}

/**
 * The steps of a review of an already-done claim: there is no commit, so no
 * diff, no checks and no conflict context; the reviewer checks the evidence
 * against the head of main (M), fetched at the start, which is the Run's start.
 */
function doneSteps(job: Job): PlanSteps<review.ReviewEnd> {
  const h = job.handoff;
  const id = str(h, "candidate", "id");
  const [repo, url] = [str(h, "repo", "name"), str(h, "repo", "url")];
  if (id === "" || repo === "" || url === "") throw new Error("The review hand-off is incomplete");
  const git = transport(job.cfg.git_env);
  let m: string | undefined;
  const store = async () => {
    m ??= await useStore(git, job.cfg, job.j.state, repo);
    return m;
  };
  // M: the head of main now, fetched at the start. The candidate's own head only says where
  // the claim was made; the verdict is bound to M.
  const start = async () => git.base(await store(), url, startBranch(h));
  let fix: VerdictFollow | undefined;
  return {
    start,
    prepare: async (scope, main) => {
      const dir = join(scope, "tree");
      await git.export(
        await store(),
        { dir, index: indexPath(job.j.state, job.id, "review") },
        main,
      );
      await git.scratch(dir);
    },
    agent: async (scope, extra, open) => {
      const main = startOf(scope) ?? (await start());
      const file = join(scope, VERDICT);
      fix = verdictOf(h, open, scope, job.j.key !== undefined);
      dropKept(scope);
      const words = alreadyDonePrompt(h, file, main, criterionIds(h), askPrompt(h) + extra);
      const [argv, stdin] = await withPrompt(job, words);
      const follow = job.continues(argv) ? fix.follow : undefined;
      const limit = runLimitMs(job.cfg, h);
      const more: [string, string][] = [["HMU_RUN_VERDICT", file]];
      return job.agent(argv, join(scope, "tree"), stdin, limit, more, follow);
    },
    finish: async (scope, ran, main, open) => {
      if (ran !== undefined && !ran.ok()) throw new Error(ran.why("the reviewer"));
      const verdict = verdictAt(h, scope, ran, () => fix ?? verdictOf(h, open, scope));
      return { candidate: id, base_sha: main, head_sha: main, verdict };
    },
  };
}
