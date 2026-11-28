/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Catching up replicas (hitmeup-server fed/replica.rs): for each replica
// group over an active link, ask its owner for the entries after the
// watermark (a signed call, through the egress policy), check the answer is
// the owner's for THIS request and each redacted header is signed by the
// owner, then apply the page in one transaction (the store checks
// continuity, dedup/equivocation and body digests).

import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { activeLink } from "@hitmeup/store/src/project/links.ts";
import type { ReplicaGroup } from "@hitmeup/store/src/project/replica.ts";
import { noteOwnerHistory } from "@hitmeup/store/src/project/replica-admission.ts";
import { applyPageLimited, type Incoming } from "@hitmeup/store/src/project/replica-apply.ts";
import { noteOwnerSeats } from "@hitmeup/store/src/project/replica-seats.ts";
import { verifyPlain } from "../ed25519.ts";
import { notify } from "../hub.ts";
import { type AppState, now } from "../state.ts";
import { ownerAnswer } from "./answers.ts";
import { canonicalId, current } from "./keys.ts";
import { parseKeys } from "./link-code.ts";
import { postSigned } from "./net.ts";

/** Entries asked for per pull. */
const PAGE = 200;

type Json = Record<string, unknown>;

const int = (v: unknown): number | null =>
  typeof v === "number" && Number.isInteger(v) ? v : null;
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

function verifyWith(keys: readonly [string, Uint8Array][], text: string, sigB64: string): boolean {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(sigB64) || sigB64.length % 4 !== 0) return false;
  const sig = new Uint8Array(Buffer.from(sigB64, "base64"));
  return keys.some(([, k]) => verifyPlain(k, text, sig));
}

/** The replica's owner and group ids go into a URL path: canonical ids only. */
export function canonicalTarget(r: ReplicaGroup): void {
  if (!canonicalId(r.group_id) || !canonicalId(r.owner_project_id)) {
    throw new Error("the replica's group or owner id is not canonical");
  }
}

/** A FULL entry at `gseq` as received: its body, and the proposal op the owner names beside it; a malformed op refuses the page. */
export function fullIncoming(e: Json, gseq: number): Incoming {
  const p = e.proposal ?? null;
  if (p !== null && !(typeof p === "string" && canonicalId(p))) {
    throw new Error(`the entry at gseq ${gseq} names a malformed proposal`);
  }
  const body = str(e.body);
  if (body === null) throw new Error("a full entry without a body");
  return {
    gseq,
    event_id: str(e.event_id) ?? "",
    kind: str(e.kind) ?? "",
    message_id: str(e.message_id),
    original_digest: str(e.original_digest) ?? "",
    body,
    sender: null,
    message_created_at: null,
    redaction_reason: null,
    proposal: p as string | null,
  };
}

/**
 * The entries of a verified page, checked against `r` and the page's own
 * bounds: positions after+1 ..= until without a gap, after <= until <= head,
 * at most PAGE, and every header for this very position and epoch.
 */
export function entries(
  page: Json,
  r: ReplicaGroup,
  epoch: number,
  pinned: readonly [string, Uint8Array][],
): Incoming[] {
  const list = page.entries;
  if (!Array.isArray(list)) throw new Error("a page without an entries list");
  const after = int(page.after);
  const until = int(page.until);
  const head = int(page.head);
  if (after === null) throw new Error("no after");
  if (until === null) throw new Error("no until");
  if (head === null) throw new Error("no head");
  const count = list.length;
  if (!(after <= until && until <= head) || until - after !== count || count > PAGE) {
    throw new Error(`a page out of its bounds (${after}..${until} of ${head}, ${count})`);
  }
  return list.map((raw, i): Incoming => {
    const e = (raw ?? {}) as Json;
    const gseq = int(e.gseq);
    if (gseq === null) throw new Error("an entry without gseq");
    if (gseq !== after + 1 + i) throw new Error(`the page skips or repeats a position at ${gseq}`);
    const header = str(e.header);
    if (header === null) {
      if (e.epoch !== epoch) throw new Error(`the entry at gseq ${gseq} is of another epoch`);
      return fullIncoming(e, gseq);
    }
    if (!verifyWith(pinned, header, str(e.header_sig) ?? "")) {
      throw new Error(`the header at gseq ${gseq} is not signed by the owner`);
    }
    let h: Json;
    try {
      h = JSON.parse(header);
    } catch {
      throw new Error("a header is not JSON");
    }
    const same =
      h.authority === r.owner_project_id &&
      h.group_id === r.group_id &&
      h.gseq === gseq &&
      h.epoch === epoch;
    if (!same) throw new Error(`the header at gseq ${gseq} is for another position`);
    const sender = (h.sender ?? {}) as Json;
    const sp = str(sender.project_id);
    const si = str(sender.principal_id);
    const proposal = str(h.proposal);
    return {
      gseq,
      event_id: str(h.event_id) ?? "",
      kind: str(h.kind) ?? "",
      message_id: str(h.message_id),
      original_digest: str(h.original_digest) ?? "",
      body: null,
      sender: sp !== null && si !== null ? [sp, si] : null,
      message_created_at: int(h.message_created_at),
      redaction_reason: str(h.reason),
      proposal: proposal !== null && canonicalId(proposal) ? proposal : null,
    };
  });
}

/** One pull for replica `r` of `db`; how many positions were applied. Throws why not. */
export async function pullOnce(st: AppState, db: ProjectDb, r: ReplicaGroup): Promise<number> {
  canonicalTarget(r);
  const link = activeLink(db, r.owner_project_id);
  if (link === null || link.id !== r.link_id) throw new Error("the link is not active");
  const t = now(st);
  const [keyId, seed] = current(db, t);
  const body = { from: db.projectId, after: r.watermark, limit: PAGE };
  const posted = await postSigned(
    st.egress,
    link.peer_url,
    r.owner_project_id,
    `groups/${r.group_id}/since`,
    body,
    keyId,
    seed,
    t,
  );
  let pinnedRaw: unknown = null;
  try {
    pinnedRaw = JSON.parse(link.peer_keys);
  } catch {
    pinnedRaw = null;
  }
  const pinned = parseKeys(pinnedRaw);
  const page = ownerAnswer(posted, link.peer_keys);
  if (
    page.project_id !== r.owner_project_id ||
    page.group_id !== r.group_id ||
    page.after !== r.watermark
  ) {
    throw new Error("the page is for another group or position");
  }
  const g = { owner: r.owner_project_id, gid: r.group_id };
  // The owner's history rule, as its signed page says.
  const history = str(page.history);
  if (history !== null) noteOwnerHistory(db, link.id, g, history, now(st));
  // The owner's seat state for this link (its generation tells a seat set it cleared; null: no delegation).
  const seats = (page.seats ?? {}) as Json;
  noteOwnerSeats(db, g, link.id, int(seats.gen) ?? 0, int(seats.epoch) ?? 0);
  const epoch = int(page.epoch);
  if (epoch === null) throw new Error("no epoch");
  const incoming = entries(page, r, epoch, pinned);
  if (incoming.length === 0) return 0;
  // Applied only if THIS link instance is still the replica's; woken members' inboxes obey this project's limits.
  const n = applyPageLimited(db, link.id, g, epoch, incoming, t, {
    inbox_wake: st.msgLimits.inboxWake,
    urgent_reserve: st.msgLimits.inboxUrgentReserve,
  });
  if (n > 0) notify(st.hub, db.projectId);
  return n;
}
