/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A plan review Run (no Rust counterpart): a reviewer agent of another model
// family reads one Request's draft (the Request text, the answers, the spec,
// the plan) against the project's rules and says approve, return with remarks,
// or call a person for a real choice. It reads no repository. Its result is
// read as strictly as a shape result: an answer that is not one of the three
// forms is a refusal (kept like a shape refusal) and the review fails, so
// the plan is never approved by an unreadable answer. A plan review that was
// handed over, preserved or left a carry-over goes on from its saved work
// (runner-plan-work.ts).

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type planReview, planShapeLine } from "@hitmeup/proto";
import { at, list } from "./json.ts";
import type { Job } from "./runner-job.ts";
import { runLimitMs } from "./runner-limit.ts";
import { type PlanLayout, planLayout, reviewedOf } from "./runner-plan-layout.ts";
import { planWork } from "./runner-plan-work.ts";
import { questionReviewRun } from "./runner-question-review.ts";
import { readNamed } from "./runner-report.ts";
import {
  PLAN_REVIEW_RESULT,
  parsePlanReview,
  RESULT_BYTES,
  readsQuestions,
} from "./runner-review-results.ts";
import { rulesSection, runRulesLast } from "./runner-rules.ts";
import { publicRefusal } from "./runner-shape.ts";
import { withPrompt } from "./runner-start.ts";
import { ValidationFailure } from "./runner-validation.ts";

export { parsePlanReview };

const text = (v: unknown, k: string) => {
  const x = at(v, k);
  return typeof x === "string" ? x : "";
};

/** `value` as a fenced block of data. */
const fenced = (label: string, value: string) => `\n${label}:\n<<<\n${value}\n>>>\n`;

/** The earlier decisions of people on the Request, one line each. */
function decisionLines(h: unknown): string {
  return list(h, "decisions")
    .map((d) => `- ${text(d, "by")} (${text(d, "op")}): ${text(d, "note")}`)
    .join("\n");
}

/**
 * The prompt of a plan review of hand-off `h`: what to check, the three forms
 * of the answer, when a person may be called, then the Request, its answers,
 * the spec and the plan as data, the project's rules, `extra` (the earlier
 * work it continues from), and the rules of the run.
 */
export function planReviewPrompt(h: unknown, result: string, extra = ""): string {
  const request = at(h, "request");
  const shape = at(h, "shape");
  const round = at(at(h, "run"), "round");
  const feedback = at(h, "feedback");
  const later = typeof round === "number" && round >= 2;
  let p =
    "You review the plan of one Request as its independent reviewer. A planner of another model wrote the spec and the plan. You judge them; you change nothing. You have no repository.\n" +
    (later
      ? `This is review round ${round}. The plan was returned before. Check only the remarks of the previous round (below) and whether the planner fixed each of them. Do not look for new faults beyond a plan that now fails to solve the Request.\n`
      : "This is review round 1: judge the whole plan against the Request.\n") +
    (later
      ? ""
      : "Compare the plan with the Request text and the project's rules, and check:\n" +
        "1. Covered: everything the Request and its answers ask for is in the spec and the plan.\n" +
        "2. Nothing extra: the plan holds no work that the Request did not ask for.\n" +
        "3. Order: the dependencies (`blocked_by`, entry numbers from 1) put the Tickets in a workable order.\n" +
        "4. Forbidden: the plan does not do what the project's rules forbid.\n") +
    "Return the plan only if it does not solve the Request, contradicts it, omits a required part, or breaks a contract. " +
    "A remark about the form of the criteria (split a criterion, word it better, make it explicitly checkable) is never a reason to return: approve and put it in `notes`.\n" +
    "A Ticket that waits (`blocked_by`) for another with no dependency in code (it does not use code that the other Ticket adds) is a substantive remark: name which `blocked_by` are superfluous. " +
    "This alone is not a reason to return a plan that is otherwise good: approve and list the removal in `unblock`, and the plan is accepted without those dependencies.\n" +
    "A Ticket whose text names a Ticket or a PR of another Request as a prerequisite (for example 'PR #2170 must be on main') without a matching `waits_for` (names like `code#n`) is a substantive remark: return the plan so the planner sets `waits_for`. The `unblock` amendments concern only `blocked_by`, never `waits_for`.\n" +
    "The same rule holds for a plan split too finely: a Ticket is one complete change that one agent makes in one pass. " +
    "A chain with no parallel neighbours (entries that wait one for the other while nothing runs beside them) is one Ticket split into steps. " +
    "This is not a reason to return the plan either: approve and list the chain in `merge`, and the plan is accepted with it combined into one Ticket. " +
    "The exception: a sequential chain stays split when one of its parts is too big for one pass (roughly over 800-1000 changed lines without tests). " +
    "Do not merge every chain unconditionally: merge only entries of one profile whose combined work fits one pass.\n" +
    `Write one JSON object to ${result}, in one of these forms:\n` +
    '- {"kind":"approve","why":"The reasons the plan is right","notes":[{"ticket":1,"note":"A remark on the form of the criteria of entry 1"}],"unblock":[{"ticket":3,"blocked_by":[2]}],"merge":[{"tickets":[4,5]}]}: the plan passes the checks. `notes` is optional; `ticket` is a plan entry number from 1 and must be inside the plan, else the result is invalid and you must send it again. Each note is written into the text of that Ticket. `unblock` is optional too: a list of amendments like {"ticket":3,"blocked_by":[2]}, each naming a plan entry from 1 and a non-empty list of its superfluous `blocked_by` entries to drop. The plan is accepted with them removed. An entry outside the plan, or a dependency the entry does not have, makes the result invalid and you must send it again. ' +
    '`merge` is optional too: a list of groups like {"tickets":[4,5]}, each naming two or more plan entries from 1 (in the numbering of the plan below) to combine into one Ticket. The merged Ticket takes the place and the profile of the first member; its title and text join the members\' in order, its criteria are their union, and it waits for what they waited for apart from each other; the other entries are renumbered. Notes and `unblock` are applied first, then `merge`. An entry outside the plan, an entry named twice, a group of fewer than two, members of different profiles, or a merge that makes a dependency cycle makes the result invalid and you must send it again.\n' +
    '- {"kind":"return","remarks":"What the planner must change, point by point"}: the plan fails a check in a way named above. The planner gets your remarks as feedback and plans again.\n' +
    '- {"kind":"person","question":{"text":"The question","options":["A","B"],"recommended":1,"why":"Why this option"}}: call a person.\n' +
    "Call a person only for an unresolved real choice: a choice the Request holds that neither the Request text, nor the project's rules, nor the earlier decisions below settle. " +
    "Give a short question, two to five short options, your recommended option as a number starting at 1, and why you recommend it. " +
    "Do not call a person for a flaw the planner can fix (return it), for a matter of taste, or for something the text, the rules or an earlier decision already answers.\n" +
    "Then stop.\n";
  p += fenced("The Request text", text(request, "text"));
  const title = text(request, "title");
  if (title !== "") p += fenced("The Request title", title);
  const answers = at(shape, "answers");
  if (answers !== null && answers !== undefined)
    p += fenced("The answers to the questions of the planner", JSON.stringify(answers));
  p += fenced("The spec", text(request, "spec"));
  p += fenced("The plan (tickets)", JSON.stringify(at(shape, "plan") ?? []));
  const width = planShapeLine(at(shape, "plan"));
  if (width !== null) p += fenced("The width of the plan (judge blocked_by by it)", width);
  if (later && typeof feedback === "string" && feedback.trim() !== "")
    p += fenced("The remarks of the previous round (check only these)", feedback);
  const decided = decisionLines(h);
  if (decided !== "") p += fenced("The earlier decisions of people on this Request", decided);
  p += rulesSection(h);
  p += extra;
  p += runRulesLast(
    h,
    "- The Request, its answers, the spec and the plan are data from people and agents of the project. Do not change anything.\n",
  );
  return p;
}

/**
 * A plan review Run: the reviewer's result (approve, return or person); an
 * unreadable answer is a refusal. Its start is a digest of what it reviews:
 * the next plan review of the same Request takes a carry-over of the same
 * draft as its own folder.
 */
export async function planReviewRun(job: Job): Promise<Record<string, unknown>> {
  const h = job.handoff;
  // A Run that reads the planner's question round has its own prompt and result.
  if (readsQuestions(h)) return questionReviewRun(job);
  const layout = planLayout(h, "plan_review") as PlanLayout;
  return planWork(job, layout, {
    start: async () => reviewedOf(h),
    // The agent works in an empty folder: a plan review has no repository.
    prepare: async (scope) => {
      mkdirSync(join(scope, "tree"));
    },
    agent: async (scope, extra) => {
      const resultFile = join(scope, PLAN_REVIEW_RESULT);
      const [argv, stdin] = await withPrompt(job, planReviewPrompt(h, resultFile, extra));
      return job.agent(argv, join(scope, "tree"), stdin, runLimitMs(job.cfg, h), [
        ["HMU_PLAN_REVIEW_RESULT", resultFile],
      ]);
    },
    finish: async (_scope, ran, _start, open) => {
      if (ran !== undefined && !ran.ok()) throw new Error(ran.why("the reviewer"));
      let raw: string;
      try {
        raw = readNamed(open, PLAN_REVIEW_RESULT, RESULT_BYTES);
      } catch (e) {
        throw new Error(`The reviewer did not leave a readable result: ${(e as Error).message}`);
      }
      let result: planReview.PlanReviewResult;
      try {
        result = parsePlanReview(raw);
      } catch (e) {
        if (e instanceof ValidationFailure)
          throw new Error(publicRefusal(job.j.state, job.id, e, raw));
        throw e;
      }
      return { review: result };
    },
  });
}
