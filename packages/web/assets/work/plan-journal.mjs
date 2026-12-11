/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The Request journal entries of plan approval, said in words: who decided
// (the reviewer agent or a person) and why. The notes come from the store
// (work-plan-review-end.ts); this only names the entry.

export const PLAN_OPS = {
  plan_approved: "Plan approved by the reviewer",
  plan_review_return: "Plan returned by the reviewer",
  plan_person_call: "Reviewer asks a person to decide",
  plan_decided: "Plan decided by a person",
  plan_decision_return: "Plan returned by a person",
  plan_review_person: "Plan sent to a person",
  plan_review_lead: "Plan sent to the lead",
  plan_lead_edited: "Lead edited and accepted the plan",
  plan_lead_approved: "Plan approved by the lead",
  plan_lead_person_call: "Lead asks a person to decide",
};

/** The words of a plan journal entry `e` ({op, by, note}), or null for any other entry. */
export function planLine(e){
  const label=Object.hasOwn(PLAN_OPS,e?.op)?PLAN_OPS[e.op]:null;
  if(label===null)return null;
  return label+", by "+e.by+(e.note?": "+e.note:"");
}
