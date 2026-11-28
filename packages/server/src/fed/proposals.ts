/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Sending queued proposals to their keepers (hitmeup-server
// fed/proposals.rs): the kept request, signed, over the replica's (or the
// DM's) link instance; settled only by the keeper's signed answer to that
// very request naming this group, link and op id. A lost answer is retried
// with the same op id (the keeper answers with the same message); a link no
// longer active refuses what was queued over it.

import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { activeLink } from "@hitmeup/store/src/project/links.ts";
import {
  expireProposals,
  proposalFailed,
  proposalSending,
  proposalUnsettled,
  queuedProposals,
  settleProposal,
} from "@hitmeup/store/src/project/proposal-sends.ts";
import type { Outcome, Proposal } from "@hitmeup/store/src/project/proposals.ts";
import { type AppState, now } from "../state.ts";
import { ownerAnswer } from "./answers.ts";
import { canonicalId, current } from "./keys.ts";
import { Failed, postSigned } from "./net.ts";

/** Proposals sent per project and round. */
const BATCH = 50;
/** How long a proposal is retried: well inside the keeper's op id memory (30 days). */
const SEND_TTL_MS = 25 * 86_400_000;

/** The outcome a verified answer gives for `p`, sent over the link the keeper knows as `ownerLink`; throws when it isn't one. */
export function outcomeOf(a: Record<string, unknown>, p: Proposal, ownerLink: string): Outcome {
  const exact =
    a.project_id === p.owner_project_id &&
    a.group_id === p.group_id &&
    a.link_id === ownerLink &&
    a.op_id === p.op_id;
  if (!exact) throw new Error("the answer is for another proposal");
  if (a.status === "accepted") {
    const m = a.message_id;
    const g = a.gseq;
    // A DM has no log position: 0.
    const at =
      typeof g === "number" && Number.isInteger(g) && (g > 0 || (p.chat === "dm" && g === 0));
    if (typeof m === "string" && canonicalId(m) && at)
      return { accepted: { message_id: m, gseq: g as number } };
    throw new Error("an acceptance without its message");
  }
  if (a.status === "refused") {
    const why = typeof a.reason === "string" ? a.reason : "refused";
    return { refused: [...why].slice(0, 200).join("") };
  }
  throw new Error("an answer without a status");
}

/** Send `p`; whether it was settled. */
async function sendOne(st: AppState, db: ProjectDb, p: Proposal): Promise<boolean> {
  const t = now(st);
  if (!canonicalId(p.owner_project_id) || !canonicalId(p.group_id)) {
    throw new Failed("the proposal's owner or group id is not canonical");
  }
  const link = activeLink(db, p.owner_project_id);
  if (link === null || link.id !== p.link_id) {
    // Never sent: refused. Sent: the keeper may have logged it (its copy settles it when it comes).
    return proposalUnsettled(
      db,
      p.op_id,
      p.link_id,
      "the link it was queued over is no longer active",
      t,
    );
  }
  const ownerLink = link.peer_link_id;
  if (ownerLink === null) throw new Failed("the link has no peer link id");
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(p.request);
  } catch {
    throw new Failed("a kept proposal is not JSON");
  }
  body.from = db.projectId;
  // The keeper takes it only over this very link instance.
  body.link = ownerLink;
  const [keyId, seed] = current(db, t);
  const what = p.chat === "dm" ? `dms/${p.group_id}/submit` : `groups/${p.group_id}/propose`;
  // From here on the keeper may have it.
  proposalSending(db, p.op_id, t);
  const posted = await postSigned(
    st.egress,
    link.peer_url,
    p.owner_project_id,
    what,
    body,
    keyId,
    seed,
    t,
  );
  let a: Record<string, unknown>;
  let outcome: Outcome;
  try {
    a = ownerAnswer(posted, link.peer_keys);
    outcome = outcomeOf(a, p, ownerLink);
  } catch (e) {
    throw new Failed((e as Error).message);
  }
  return settleProposal(db, p.op_id, link.id, outcome, t);
}

/**
 * Send `db`'s due proposals, the earliest due first; how many were settled.
 * One still queued when the keeper would forget its op id is ended first,
 * so a late retry never posts twice.
 */
export async function sendAll(st: AppState, db: ProjectDb): Promise<number> {
  const t = now(st);
  try {
    expireProposals(db, t - SEND_TTL_MS, t);
  } catch (e) {
    console.warn("proposals not expired:", e);
  }
  let n = 0;
  for (const p of queuedProposals(db, BATCH, t)) {
    try {
      if (await sendOne(st, db, p)) n += 1;
    } catch (e) {
      const f = e instanceof Failed ? e : new Failed(e instanceof Error ? e.message : String(e));
      const asked = f.retryAfterS === null ? null : f.retryAfterS * 1000;
      try {
        proposalFailed(db, p.op_id, f.why, asked, now(st));
      } catch {
        // Tried again on the next pass.
      }
    }
  }
  return n;
}
