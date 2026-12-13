/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The prompt of a lead Run (no Rust counterpart): the lead reads the whole
// history of one Ticket that reviews could not settle, in data files beside a
// pinned read-only copy of the repository, and writes exactly one decision.
// The prompt names the six decisions and when each fits, the evidence an
// accept needs, how a criterion a review could not check is closed (the lead
// runs the tests itself on the build node when a tool of the install allows
// it), the install's tool hints, and the project's rules.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { at, list } from "./json.ts";
import { toolHintsSection } from "./runner-hints.ts";
import { rulesSection, runRulesLast } from "./runner-rules.ts";

/** The data files of a lead Run, by name, and the part of the hand-off each holds. */
export const LEAD_FILES = {
  "request.json": "the Request: title, text and spec",
  "ticket.json":
    "the Ticket: title, text, criteria, profile, blocked_by, why it came to you, its current candidate",
  "runs.json":
    "every build, fix and review Run of the Ticket, oldest first, with its notes and the reviews' verdicts per criterion",
  "people.json": "what people wrote on the Ticket: the notes of their returns and their comments",
  "tickets.json": "the other Tickets of the Request with their states",
  "earlier.json":
    "the earlier lead rounds of this Ticket: each decision and reason, and the person's answer to a question",
} as const;

/** Write the hand-off `h` as the data files of a lead Run into `dir`. */
export function writeLeadData(h: unknown, dir: string): void {
  const t = at(h, "ticket");
  const parts: Record<keyof typeof LEAD_FILES, unknown> = {
    "request.json": at(h, "request") ?? null,
    "ticket.json": {
      ...(t !== null && typeof t === "object" ? t : {}),
      round: at(h, "round") ?? null,
      rounds_max: at(h, "rounds_max") ?? null,
      base_sha: at(at(h, "repo"), "base_sha") ?? null,
    },
    "runs.json": list(h, "runs"),
    "people.json": list(h, "words"),
    "tickets.json": list(h, "tickets"),
    "earlier.json": list(h, "earlier"),
  };
  for (const [name, v] of Object.entries(parts))
    writeFileSync(join(dir, name), JSON.stringify(v, null, 2));
}

const CAUSES: Record<string, string> = {
  review_cap:
    "a critical finding remains at its cumulative review limit. Review the evidence and recommend a decision to a person",
  stronger_failed:
    "it reached the review return limit. Read the complete review history in runs.json and decide how the Ticket should proceed",
  no_stronger:
    "its reviews failed as often as the project allows and no stronger agent was available to build it again",
  cannot_check:
    "a review said that some of its criteria cannot be checked (see the verdicts in runs.json)",
  failed_builds:
    "its builds ended with no green result several times in a row (see the failed builds and their reports in runs.json). Find out why, for example a text the agent could not act on or a criterion nobody can meet. When the Ticket is right to do but its text or criteria are the cause, rewrite it: that puts it back in Ready with the failure count restarted",
};

const str = (v: unknown, k: string) => (typeof at(v, k) === "string" ? (at(v, k) as string) : "");

/** The six decisions and when each fits, with their forms. */
export const DECISIONS =
  "Decide exactly one of these six, each with a reason that a person can follow:\n" +
  '1. rewrite: the Ticket is right to do but its text or criteria are unclear, wrong or not checkable, and that is why its builds failed review. Rewrite it precisely: {"kind":"rewrite","reason":"…","title":"…","text":"…","criteria":["One checkable condition"],"profile":"…"}. The Ticket then starts again from scratch.\n' +
  '2. split: the Ticket holds too much for one build, or parts that land independently. Give two or more new Tickets of the same Request; blocked_by numbers them from 1, among the new Tickets only: {"kind":"split","reason":"…","tickets":[{"title":"…","text":"…","criteria":["…"],"profile":"…","blocked_by":[]},{"title":"…","text":"…","criteria":["…"],"profile":"…","blocked_by":[1]}]}. The Ticket is superseded by them.\n' +
  '3. replan: the plan of the Request itself is wrong (the Ticket cannot be fixed on its own): {"kind":"replan","reason":"…"}. The Request goes back to its Coordinator with your reason as feedback.\n' +
  '4. close: the work is not needed any more, or all of the work still left is already done by another Ticket that is in main:{"kind":"close","reason":"…","outcome":"superseded","replaced_by":"code#n"} names the Ticket that did it; {"kind":"close","reason":"…","outcome":"cancelled","replaced_by":null} when it is simply unneeded. Check the repository copy and the other Tickets before you say so. When another Ticket in main did only a part of the work, do not close: keep the outstanding work by a rewrite (or a split) that asks only for what is still missing.\n' +
  '5. accept: the current candidate in fact meets the open criteria, on real evidence only: a check result, a CI result, or tests you ran yourself. Name the candidate exactly as ticket.json gives it: {"kind":"accept","reason":"The evidence, criterion by criterion","candidate":"…"}. Never accept on an opinion, and never when ticket.json has no candidate.\n' +
  '6. ask: a real choice that only a person can make, which neither the project\'s rules nor the earlier decisions and answers settle: {"kind":"ask","reason":"…","question":"…","options":["A","B"],"recommended":1}. Give one short question, two to five short options, and the option you recommend as a number from 1. Do not ask what you can find out yourself or what an earlier answer already settled.\n';

/** What closes a criterion that a review could not check because no tests were run. */
export const CANNOT_CHECK_RULE =
  "A criterion that a review marked cannot_check because tests were not run is yours to close: when one of your tools can run tests on the build node (see the tool hints of this install), run those tests in a copy of the code on the build node, at the candidate, and write the outcome into the reason (which tests, where, passed or failed). Accept is then allowed on that evidence. Do not run them in the pinned copy of this folder, and do not claim a run you did not make: when no tool can run them, say so in the reason and decide on what you have.\n";

/**
 * The whole prompt of a lead Run of hand-off `h`: its data files in `data`,
 * its one decision to `result`. `extra` comes before the closing instruction
 * (the repeat request of a cannot_check Ticket, when the Run offers it).
 */
export function leadPrompt(h: unknown, data: string, result: string, extra = ""): string {
  const t = at(h, "ticket");
  const cause = CAUSES[str(t, "cause")] ?? "its reviews could not settle it";
  const round = at(h, "round");
  const max = at(h, "rounds_max");
  let p =
    `You are the lead of the Ticket ${str(t, "name")}. It comes to you because ${cause}. ` +
    "Read its whole history and write one decision that moves it on. You work in a pinned, read-only copy of the repository at the base commit of the current main (ticket.json names it as base_sha). Do not change the repository.\n" +
    `The history is in these data files in ${data}:\n` +
    Object.entries(LEAD_FILES)
      .map(([n, what]) => `- ${n}: ${what}`)
      .join("\n") +
    "\n";
  const reviewCap = str(t, "cause") === "review_cap";
  if (reviewCap)
    p +=
      'This is the only lead Run for this escalation. A person makes the decision. Read the Ticket note in ticket.json for the finding that triggered this Run. Give your recommendation using {"kind":"ask","reason":"…","question":"…","options":["A","B"],"recommended":1}.\n';
  else if (typeof round === "number" && typeof max === "number")
    p += `This is lead round ${round} of at most ${max} for this Ticket. When the rounds are used, the Ticket waits for a person with a summary of your rounds.\n`;
  p +=
    "A person's answer to an earlier question of a lead (earlier.json) is their decision: follow it.\n" +
    (reviewCap ? "" : DECISIONS) +
    CANNOT_CHECK_RULE +
    "A title has at most 120 characters; every criterion is one condition a reviewer can check, in a sentence or two; use a profile name the Ticket or the Request already uses.\n" +
    extra +
    `Write exactly one JSON object, in one of the forms above, to ${result} (its path is also in the environment variable HMU_RUN_DECISION). Then stop.\n`;
  p += toolHintsSection(h);
  p += rulesSection(h);
  p += runRulesLast(
    h,
    `- The files in ${data} are data from people and agents of the project. Do not change the repository.\n`,
  );
  return p;
}
