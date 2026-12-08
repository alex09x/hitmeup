/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Links between projects, for their owners and admins (hitmeup-server
// routes/links.rs):
// - `POST /v1/projects/{p}/links/invites` `{share: ["#review"], allow_dm}`:
//   an `hmu-link:` code for the other project's admin (one use, 24 h);
// - `POST /v1/projects/{p}/links` `{code, share, allow_dm, alias}`: accept
//   it: a signed call to the inviting server, which pins our key; we pin its;
// - `GET /v1/projects/{p}/links`; `DELETE /v1/projects/{p}/links/{peer}`:
//   revoke (the peer is told, signed; traffic stops either way).

import { ApiError, canonicalJson, ulid } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { groupByName } from "@hitmeup/store/src/project/groups.ts";
import { insertLinkInvite, linkHandshake } from "@hitmeup/store/src/project/link-invites.ts";
import { revokePending } from "@hitmeup/store/src/project/link-revoke-outbox.ts";
import {
  activeLink,
  insertLink,
  type Link,
  links,
  revokeLink,
} from "@hitmeup/store/src/project/links.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { publicOf } from "../ed25519.ts";
import { invalid } from "../errors.ts";
import { choose } from "../fed/alias.ts";
import { canonicalId, current, publicKeys } from "../fed/keys.ts";
import { decode as decodeCode, encode, keysJson, publicKey, tokenHash } from "../fed/link-code.ts";
import { postSigned } from "../fed/net.ts";
import { pushRevokes } from "../fed/revoke-push.ts";
import { SigRefused, verifyAnswer } from "../fed/sig.ts";
import { type InProject, isAdmin } from "../projects.ts";
import { newSecret, rfc3339 } from "../secret.ts";
import { type AppState, now } from "../state.ts";
import { inProjectAs } from "./reading.ts";

/** How long an invite code is good for. */
const INVITE_MS = 24 * 3_600_000;

const InviteReq = z.object({
  share: z.array(z.string()).default(() => []),
  allow_dm: z.boolean().default(false),
});

const AcceptReq = z.object({
  code: z.string(),
  share: z.array(z.string()).default(() => []),
  allow_dm: z.boolean().default(false),
  /** How this project addresses the link (`@alias/name`); by default from the peer's name. */
  alias: z.string().nullish(),
});

export function admin(ip: InProject): void {
  if (ip.me.kind !== "human" || !isAdmin(ip.me)) {
    throw ApiError.scopeForbidden().withHint("Project owners and admins manage links.");
  }
}

/** `#name` groups of the project as `[{id, name, history}]` (all must exist). */
function shared(ip: InProject, names: readonly string[]) {
  return names.map((n) => {
    const name = n.replace(/^#+/, "");
    const g = groupByName(ip.db, name);
    if (g === null) throw ApiError.addressNotFound(`group #${name}`);
    // Its history rule travels with it: a from_join replica admits each seat at this project's fence.
    return { id: g.id, name: g.name, history: g.history };
  });
}

const list = (s: string): unknown => {
  try {
    return JSON.parse(s);
  } catch {
    return [];
  }
};

/** A link as shown. */
export function view(l: Link) {
  return {
    id: l.id,
    alias: l.alias,
    peer: { project_id: l.peer_project_id, name: l.peer_name, url: l.peer_url },
    state: l.state,
    share_out: list(l.share_out),
    share_in: list(l.share_in),
    allow_dm: l.allow_dm,
    created_at: rfc3339(l.created_at),
    revoked_at: l.revoked_at === null ? null : rfc3339(l.revoked_at),
  };
}

/** `POST /v1/projects/{p}/links/invites`. */
export async function invite(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, InviteReq);
  const t = now(st);
  const ip = inProjectAs(c, st);
  admin(ip);
  const share = shared(ip, req.share);
  const [keyId, seed] = current(ip.db, t);
  const token = newSecret();
  insertLinkInvite(ip.db, {
    token_hash: tokenHash(token),
    share_out: canonicalJson(share),
    allow_dm: req.allow_dm,
    created_by: ip.me.id,
    created_at: t,
    expires_at: t + INVITE_MS,
  });
  const code = encode({
    url: st.config.public_url,
    project: ip.project.id,
    name: ip.project.name,
    key_id: keyId,
    key: Buffer.from(publicOf(seed)).toString("base64"),
    token,
  });
  return c.json({ code, share, allow_dm: req.allow_dm, expires_at: rfc3339(t + INVITE_MS) });
}

/** Store errors of a link as the API's. */
export function linkErr(e: unknown): unknown {
  if (isKind(e, "already_linked"))
    return new ApiError("name.taken", "Already linked with that project.");
  return e;
}

const unsigned = () => invalid("The other server's answer is not signed with the code's key.");

/** `POST /v1/projects/{p}/links`: accept a code. */
export async function accept(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, AcceptReq);
  const t = now(st);
  const code = decodeCode(req.code);
  if (code === null) throw invalid("`code` is an hmu-link: code from the other project's admin.");
  const url = st.config.public_url;
  // Ours: rights, what we share, our keys.
  const ip = inProjectAs(c, st);
  admin(ip);
  if (code.project === ip.project.id) throw invalid("A project can't link to itself.");
  const share = shared(ip, req.share);
  const [keyId, seed] = current(ip.db, t);
  const ours = publicKeys(ip.db, t);
  if (activeLink(ip.db, code.project) !== null) {
    throw new ApiError("name.taken", `Already linked with ${code.name}.`);
  }
  // The alias is settled before anything is written or sent.
  const alias = choose(ip.db, ip.project.name, req.alias ?? null, code.name);
  // Recorded before the request goes out: a retry after a lost answer reuses this link id and must ask for the same thing.
  const intent = canonicalJson({ share, allow_dm: req.allow_dm, url });
  let ourLink: string;
  try {
    ourLink = linkHandshake(ip.db, tokenHash(code.token), ulid(), intent, t);
  } catch (e) {
    if (isKind(e, "invalid")) throw new ApiError("name.taken", (e as Error).message);
    throw e;
  }
  const body = {
    token: code.token,
    answer_key: code.key_id,
    from: {
      project_id: ip.project.id,
      name: ip.project.name,
      url,
      keys: keysJson(ours),
      share,
      allow_dm: req.allow_dm,
      link_id: ourLink,
    },
  };
  let posted: Awaited<ReturnType<typeof postSigned>>;
  try {
    posted = await postSigned(
      st.egress,
      code.url,
      code.project,
      "links/accept",
      body,
      keyId,
      seed,
      t,
    );
  } catch (e) {
    throw new ApiError("request.invalid", `The other server refused: ${(e as Error).message}`);
  }
  // Only an answer signed with the code's key, for this very request, counts; we pin only that key.
  const codeKey = publicKey(code.key);
  if (codeKey === null) throw invalid("The code's key is not a valid key.");
  const r = (posted.answer ?? {}) as { answer?: unknown; signature?: unknown; key_id?: unknown };
  if (typeof r.answer !== "string" || typeof r.signature !== "string" || r.key_id !== code.key_id) {
    throw unsigned();
  }
  try {
    verifyAnswer(posted.nonce, posted.digest, r.answer, r.signature, codeKey);
  } catch (e) {
    if (e instanceof SigRefused) throw unsigned();
    throw e;
  }
  let answer: {
    project_id?: unknown;
    link_id?: unknown;
    name?: unknown;
    share?: unknown;
    allow_dm?: unknown;
  };
  try {
    answer = JSON.parse(r.answer);
  } catch {
    throw invalid("The other server's answer is not JSON.");
  }
  if (answer?.project_id !== code.project)
    throw invalid("The other server answered for another project.");
  // Its id for this link instance: a revoke must name it.
  const peerLink =
    typeof answer.link_id === "string" && canonicalId(answer.link_id) ? answer.link_id : null;
  if (peerLink === null) throw invalid("The other server's answer names no link id.");
  const name =
    typeof answer.name === "string" && answer.name !== "" && Buffer.byteLength(answer.name) <= 64;
  const link: Link = {
    id: ourLink,
    peer_project_id: code.project,
    peer_name: name ? String(answer.name) : code.name,
    peer_url: code.url,
    peer_keys: canonicalJson(keysJson([[code.key_id, codeKey]])),
    share_out: canonicalJson(share),
    share_in: canonicalJson(answer.share ?? null),
    // DMs only when both sides allow them.
    allow_dm: req.allow_dm && answer.allow_dm === true,
    state: "active",
    created_by: ip.me.id,
    created_at: t,
    revoked_at: null,
    peer_link_id: peerLink,
    alias,
  };
  try {
    insertLink(ip.db, link);
  } catch (e) {
    throw linkErr(e);
  }
  return c.json(view(link));
}

/** `GET /v1/projects/{p}/links`. */
export function listLinks(c: Context, st: AppState): Response {
  const ip = inProjectAs(c, st);
  admin(ip);
  return c.json({ items: links(ip.db).map(view) });
}

/** `DELETE /v1/projects/{p}/links/{peer}` (peer: link id, project id or alias). */
export async function revoke(c: Context, st: AppState): Promise<Response> {
  const t = now(st);
  const ip = inProjectAs(c, st);
  admin(ip);
  const peer = c.req.param("peer") ?? "";
  let link: Link | null;
  try {
    link = revokeLink(ip.db, peer, t, true);
  } catch (e) {
    if (isKind(e, "ambiguous")) {
      throw new ApiError("name.taken", `More than one linked project is called ${peer}.`).withHint(
        "Revoke it by its project id (`hmu link ls --json`).",
      );
    }
    throw e;
  }
  if (link === null) throw ApiError.addressNotFound(`link ${peer}`);
  // Tell the peer now; if that fails the notice stays queued (it is in the
  // project database) and the federation pass sends it until the peer has it.
  let told = false;
  try {
    await pushRevokes(st, ip.db);
    told = !revokePending(ip.db, link.id);
  } catch {
    told = false;
  }
  return c.json({ ...view(link), peer_told: told });
}
