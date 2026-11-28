/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A shared group's owner side of the federation API (hitmeup-server
// routes/fed_pages.rs, fed_seats.rs and fed_fence.rs). The caller signs
// with the key pinned for its link; the group must be shared over that
// link; every answer is signed for that very request.
// - `groups/{g}/since` `{from, after, limit}`: a page of the group's log. A
//   FULL entry carries its canonical `body`; a REDACTED one its `header`
//   with `header_sig`, the owner's signature over it, checkable later.
// - `groups/{g}/seats` `{from, epoch, seats}`: the linked project's seat
//   list, applied only under the owner's delegation, by a higher epoch.
// - `groups/{g}/fence` `{from}`: the admission fence (the log head now).

import { ApiError, canonicalJson } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import type { GroupEvent } from "@hitmeup/store/src/project/group-log.ts";
import { groupPage } from "@hitmeup/store/src/project/group-page.ts";
import { group } from "@hitmeup/store/src/project/groups.ts";
import { activeLink } from "@hitmeup/store/src/project/links.ts";
import { admissionFence } from "@hitmeup/store/src/project/replica-admission.ts";
import { listGen, seatState } from "@hitmeup/store/src/project/seat-reads.ts";
import { applySeatList, type SeatEntry } from "@hitmeup/store/src/project/seats.ts";
import { project as projectById } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { signWith } from "../ed25519.ts";
import { invalid } from "../errors.ts";
import { signedAnswer } from "../fed/answers.ts";
import { canonicalId, current } from "../fed/keys.ts";
import { parseKeys } from "../fed/link-code.ts";
import { check } from "../fed/net.ts";
import type { Verified } from "../fed/sig.ts";
import { getProjectDb } from "../projects.ts";
import { type AppState, now } from "../state.ts";
import { signedBody } from "./fed.ts";

/** The most entries one page returns. */
const MAX_PAGE = 200;
/** The most seats one list may name. */
const MAX_LIST = 1000;

type Json = Record<string, unknown>;

const notFound = (what: string) => ApiError.addressNotFound(what);

/** A short plain string, or null. */
function short(v: unknown, max: number): string | null {
  if (typeof v !== "string" || v === "" || Buffer.byteLength(v) > max) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused.
  return /[\u0000-\u001f\u007f-\u009f]/.test(v) ? null : v;
}

/** The canonical text of a redacted entry's header. */
export function headerText(owner: string, e: GroupEvent): string {
  let sender: unknown = null;
  try {
    sender = e.sender === null ? null : JSON.parse(e.sender);
  } catch {
    sender = null;
  }
  return canonicalJson({
    authority: owner,
    group_id: e.group_id,
    epoch: e.epoch,
    gseq: e.gseq,
    event_id: e.event_id,
    kind: e.kind,
    message_id: e.message_id,
    creation_gseq: e.creation_gseq,
    original_digest: e.original_digest,
    redacted_by_gseq: e.redacted_by_gseq,
    reason: e.redaction_reason,
    at: e.at,
    sender,
    message_created_at: e.message_created_at,
    proposal: e.proposal,
  });
}

/** A FULL entry: its canonical `body` and, beside it, the proposal op the message came from. */
export const fullEntry = (e: GroupEvent, body: string) => ({
  gseq: e.gseq,
  epoch: e.epoch,
  event_id: e.event_id,
  kind: e.kind,
  message_id: e.message_id,
  creation_gseq: e.creation_gseq,
  original_digest: e.original_digest,
  at: e.at,
  body,
  proposal: e.proposal,
});

/** A request to `/fed/v1/{p}/groups/{g}/…`: its body and caller, checked in Rust's order (`gCheck`: the group id must be canonical). */
async function groupCall(c: Context, gCheck: boolean) {
  const { raw, v, path } = await signedBody(c);
  const peer = typeof v.from === "string" && canonicalId(v.from) ? v.from : null;
  if (peer === null) throw invalid("`from` is the calling project's id.");
  const g = c.req.param("g") ?? "";
  if (gCheck && !canonicalId(g)) throw notFound("group");
  return { raw, v, path, peer, g };
}

/** The caller's active link, the project and its database. */
function resolveGroup(c: Context, st: AppState, call: Awaited<ReturnType<typeof groupCall>>) {
  const { raw, v, path, peer, g } = call;
  const project = projectById(st.db, c.req.param("p") ?? "");
  if (project === null) throw notFound("project");
  const db = getProjectDb(st.projects, project.id);
  const link = activeLink(db, peer);
  if (link === null) throw notFound("link");
  let pinned: [string, Uint8Array][] = [];
  try {
    pinned = parseKeys(JSON.parse(link.peer_keys));
  } catch {
    pinned = [];
  }
  return { v, g, project, db, link, raw, path, pinned };
}

const verifyFor = (st: AppState, c: Context, s: ReturnType<typeof resolveGroup>): Verified =>
  check(
    st,
    s.path,
    c.req.raw.headers,
    s.raw,
    (id) => s.pinned.find(([k]) => k === id)?.[1] ?? null,
  );

const intOr = (v: unknown, d: number) => (typeof v === "number" && Number.isInteger(v) ? v : d);

/** `POST /fed/v1/{p}/groups/{g}/since`. */
export async function since(c: Context, st: AppState): Promise<Response> {
  const s = resolveGroup(c, st, await groupCall(c, true));
  const after = Math.max(intOr(s.v.after, 0), 0);
  const limit = Math.min(Math.max(intOr(s.v.limit, MAX_PAGE), 1), MAX_PAGE);
  const ver = verifyFor(st, c, s);
  // In ONE snapshot, after the signature check: link, sharing, retention, then epoch, head and entries.
  const t = now(st);
  const page = groupPage(s.db, s.link.id, s.g, after, limit, t);
  if (page === null) throw notFound("group");
  const [, seed] = current(s.db, t);
  const entries = page.entries.map((e) => {
    if (e.body !== null) return fullEntry(e, e.body);
    const header = headerText(s.project.id, e);
    return {
      gseq: e.gseq,
      header,
      header_sig: Buffer.from(signWith(seed, header)).toString("base64"),
    };
  });
  const until = page.entries.at(-1)?.gseq ?? after;
  // The seats this link holds here: a new generation asks the peer for a new list; null without a delegation.
  const st8 = seatState(s.db, s.link.id, s.g);
  const seats = st8 === null ? null : { gen: st8.seat_gen, epoch: st8.list_epoch };
  // Its history rule: a from_join replica admits each seat at a fence.
  const history = group(s.db, s.g)?.history ?? null;
  return c.json(
    signedAnswer(
      s.db,
      ver,
      {
        project_id: s.project.id,
        group_id: s.g,
        epoch: page.epoch,
        head: page.head,
        after,
        until,
        entries,
        seats,
        history,
      },
      t,
    ),
  );
}

/** `POST /fed/v1/{p}/groups/{g}/seats`. */
export async function seats(c: Context, st: AppState): Promise<Response> {
  const call = await groupCall(c, false);
  const epoch = call.v.epoch;
  if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch <= 0) {
    throw invalid("`epoch` is a positive number.");
  }
  // Only an explicit `[]` removes everyone: a missing or malformed list is refused, and changes nothing.
  const list = call.v.seats;
  if (!Array.isArray(list)) throw invalid("`seats` is the list of seats (`[]`: none).");
  if (list.length > MAX_LIST) throw invalid("At most 1000 seats per list.");
  const entries: SeatEntry[] = list.map((raw) => {
    const e = (raw ?? {}) as Json;
    const remote = short(e.id, 64);
    if (remote === null || !canonicalId(remote)) throw invalid("Each seat names its member's id.");
    const roles = (Array.isArray(e.roles) ? e.roles : [])
      .flatMap((r) => short(r, 64) ?? [])
      .slice(0, 32);
    return { remote_id: remote, name: short(e.name, 64) ?? "", roles };
  });
  const s = resolveGroup(c, st, call);
  const ver = verifyFor(st, c, s);
  let applied: string;
  try {
    applied = applySeatList(s.db, s.link.id, s.g, epoch, ver.digest, entries, now(st));
  } catch (e) {
    if (isKind(e, "forbidden")) {
      throw new ApiError(
        "scope.forbidden",
        "No seats are delegated to this link for that group.",
      ).withHint("The group's owner delegates seats first.");
    }
    if (isKind(e, "invalid")) throw new ApiError("name.taken", (e as Error).message);
    throw e;
  }
  // The generation this list was applied in (seats cleared since must still ask the peer for a new list).
  const t = now(st);
  const gen = listGen(s.db, s.link.id, s.g, epoch) ?? 0;
  return c.json(
    signedAnswer(
      s.db,
      ver,
      {
        project_id: s.project.id,
        group_id: s.g,
        link_id: s.link.id,
        epoch,
        digest: ver.digest,
        applied: applied === "applied",
        gen,
      },
      t,
    ),
  );
}

/** `POST /fed/v1/{p}/groups/{g}/fence`. */
export async function fence(c: Context, st: AppState): Promise<Response> {
  const s = resolveGroup(c, st, await groupCall(c, true));
  const ver = verifyFor(st, c, s);
  const f = admissionFence(s.db, s.link.id, s.g);
  if (f === null) throw notFound("group");
  const t = now(st);
  return c.json(
    signedAnswer(
      s.db,
      ver,
      {
        project_id: s.project.id,
        group_id: s.g,
        link_id: s.link.id,
        epoch: f.epoch,
        head: f.head,
        at: t,
      },
      t,
    ),
  );
}
