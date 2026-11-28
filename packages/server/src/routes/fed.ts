/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The server-to-server API (hitmeup-server routes/fed.rs, `/fed/v1/{p}/…`):
// no user tokens; every request is signed with the calling project's key.
// - `links/accept`: the caller redeems our one-time invite. Only a live
//   invite (or its own redeemer retrying) gets any work done, before any
//   signature is checked. The caller proves the key it sends (the request is
//   signed with it); we pin that key. Our answer is signed with the key the
//   invite code carried, for exactly that request.
// - `links/revoke`: signed with the key we pinned for the caller, naming the
//   caller's id for this link (an old revoke can't end a new link).

import { ApiError, canonicalJson, ulid } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import {
  acceptLinkInvite,
  linkInviteGate,
  redeemedLink,
} from "@hitmeup/store/src/project/link-invites.ts";
import { activeLink, type Link, revokeLink } from "@hitmeup/store/src/project/links.ts";
import { principal } from "@hitmeup/store/src/project/principals.ts";
import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import { project as projectById } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { bodyBytes } from "../body.ts";
import { invalid } from "../errors.ts";
import { choose } from "../fed/alias.ts";
import { canonicalId, publicKeys, signing } from "../fed/keys.ts";
import { keysJson, parseKeys, tokenHash } from "../fed/link-code.ts";
import { check, MAX_BODY, peerOrigin } from "../fed/net.ts";
import { signAnswer } from "../fed/sig.ts";
import { getProjectDb } from "../projects.ts";
import { type AppState, now } from "../state.ts";
import { linkErr } from "./links.ts";

/** The most keys a peer may ask us to pin. */
const MAX_KEYS = 4;

type Json = Record<string, unknown>;

const notFound = (what: string) => ApiError.addressNotFound(what);

/** A short plain string field, or null. */
function short(v: unknown, max: number): string | null {
  if (typeof v !== "string" || v === "" || Buffer.byteLength(v) > max) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is refused.
  return /[\u0000-\u001f\u007f-\u009f]/.test(v) ? null : v;
}

/** A signed request's raw body (at most MAX_BODY), its JSON and the path it was sent to. */
export async function signedBody(c: Context): Promise<{ raw: Uint8Array; v: Json; path: string }> {
  const raw = await bodyBytes(c, MAX_BODY);
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    throw invalid("The body is JSON.");
  }
  const u = new URL(c.req.url);
  return {
    raw,
    v: (v !== null && typeof v === "object" ? v : {}) as Json,
    path: `${u.pathname}${u.search}`,
  };
}

/** The project of `/fed/v1/{p}` and its database. */
function fedProject(c: Context, st: AppState) {
  const p = projectById(st.db, c.req.param("p") ?? "");
  if (p === null) throw notFound("project");
  return { project: p, db: getProjectDb(st.projects, p.id) };
}

const ringOf = (keys: [string, Uint8Array][]) => (id: string) =>
  keys.find(([k]) => k === id)?.[1] ?? null;

/** `POST /fed/v1/{p}/links/accept`. */
export async function acceptLink(c: Context, st: AppState): Promise<Response> {
  const { raw, v, path } = await signedBody(c);
  const from = (v.from ?? {}) as Json;
  const theirs = parseKeys(from.keys);
  if (theirs.length === 0 || theirs.length > MAX_KEYS)
    throw invalid("`from.keys` lists 1 to 4 keys.");
  const peerId = short(from.project_id, 64);
  if (peerId === null || !canonicalId(peerId))
    throw invalid("`from.project_id` is the calling project's id.");
  let peerUrl: string;
  try {
    peerUrl = peerOrigin(typeof from.url === "string" ? from.url : "");
  } catch (e) {
    throw invalid(`\`from.url\`: ${(e as Error).message}`);
  }
  const answerKey = short(v.answer_key, 128);
  if (answerKey === null) throw invalid("`answer_key` is the key id the code carried.");
  const th = tokenHash(typeof v.token === "string" ? v.token : "");
  const t = now(st);
  const { project, db } = fedProject(c, st);
  // Before any work for the caller: a live invite whose issuer may still link, or the one this very peer already redeemed (a retry).
  const refused = () => notFound("link invite (unknown, used or expired)");
  const peerLink = short(from.link_id, 64);
  if (peerLink === null || !canonicalId(peerLink))
    throw invalid("`from.link_id` is the caller's link id.");
  // The keys the signature must match: those offered now, or, for a retry by the redeemer, ONLY the keys pinned when it redeemed.
  let ring = theirs;
  const gate = linkInviteGate(db, th, t);
  if (gate === null) throw refused();
  if ("redeemed_by" in gate) {
    if (gate.redeemed_by !== peerId) throw refused();
    const made = redeemedLink(db, th);
    if (made === null) throw refused();
    ring = parseKeys(JSON.parse(made.peer_keys));
  } else {
    const acc = principal(db, gate.open.issuer)?.account_id ?? null;
    const a = acc === null ? null : accountById(st.db, acc);
    if (a === null || a.disabled_at !== null) throw refused();
  }
  const answerSeed = signing(db, answerKey, t);
  if (answerSeed === null) throw invalid("`answer_key` is not a valid key of this project.");
  // Proof of possession: signed with one of the keys of the ring, and that key is the calling project's.
  const ver = check(st, path, c.req.raw.headers, raw, ringOf(ring));
  if (!ver.key_id.startsWith(`${peerId}.`))
    throw invalid("The signing key belongs to another project.");
  const peerName = short(from.name, 64) ?? peerId;
  const alias = choose(db, project.name, null, peerName);
  let link: Link = {
    id: ulid(),
    peer_project_id: peerId,
    peer_name: peerName,
    alias,
    peer_url: peerUrl,
    peer_keys: canonicalJson(keysJson(theirs)),
    share_out: "[]",
    share_in: canonicalJson(from.share ?? null),
    allow_dm: from.allow_dm === true,
    state: "active",
    created_by: null,
    created_at: t,
    revoked_at: null,
    peer_link_id: peerLink,
  };
  try {
    link = acceptLinkInvite(db, th, link, ver.key_id, t);
  } catch (e) {
    if (isKind(e, "not_found")) throw refused();
    throw linkErr(e);
  }
  const answer = canonicalJson({
    project_id: project.id,
    name: project.name,
    url: st.config.public_url,
    keys: keysJson(publicKeys(db, t)),
    share: JSON.parse(link.share_out),
    allow_dm: link.allow_dm,
    link_id: link.id,
  });
  return c.json({ answer, key_id: answerKey, signature: signAnswer(ver, answer, answerSeed) });
}

/** `POST /fed/v1/{p}/links/revoke`. */
export async function revokeLinkFed(c: Context, st: AppState): Promise<Response> {
  const { raw, v, path } = await signedBody(c);
  const peer = typeof v.from === "string" && canonicalId(v.from) ? v.from : null;
  if (peer === null) throw notFound("link");
  const { db } = fedProject(c, st);
  const link = activeLink(db, peer);
  if (link === null) throw notFound("link");
  check(st, path, c.req.raw.headers, raw, ringOf(parseKeys(JSON.parse(link.peer_keys))));
  // It must name this link instance (not an earlier one with the same peer).
  if (link.peer_link_id === null) {
    throw new ApiError(
      "name.taken",
      "This link has no instance id: a revoke can't be matched to it.",
    ).withHint("Revoke it on this side too, then link again.");
  }
  if (v.link !== link.peer_link_id) throw notFound("link");
  revokeLink(db, link.id, now(st));
  return c.json({ revoked: true });
}
