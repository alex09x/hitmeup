/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Shared fixtures of the replica tests: an owner's group shared in over
// link L1, and log entries as the owner signs them.

import { createHash } from "node:crypto";
import type { Link } from "../src/project/links.ts";
import type { Principal } from "../src/project/principals.ts";
import type { Incoming } from "../src/project/replica-apply.ts";

export const OWNER = "01J0WNER000000000000000000";
export const OG = "01JGR0VP000000000000000000";
export const ME = "01JME00000000000000000000A";
/** The owner group as the replica tests name it. */
export const G = { owner: OWNER, gid: OG };

export function person(id: string, kind = "human"): Principal {
  return {
    id,
    name: id.toLowerCase(),
    kind,
    account_id: kind === "human" ? `acc-${id}` : null,
    role: id === "ALEX" ? "owner" : "member",
    audit: false,
    about: null,
    created_at: 1,
    paused_at: null,
    removed_at: null,
    roles: [],
  };
}

export const ops = (history = "all") => `[{"id":"${OG}","name":"ops","history":"${history}"}]`;

export function link(shareIn: string, by: string | null, over: Partial<Link> = {}): Link {
  return {
    id: "L1",
    peer_project_id: OWNER,
    peer_name: "acme",
    peer_url: "https://acme.example",
    peer_keys: "[]",
    share_out: "[]",
    share_in: shareIn,
    allow_dm: false,
    state: "active",
    created_by: by,
    created_at: 5,
    revoked_at: null,
    peer_link_id: "01JB1NK0000000000000000000",
    alias: "acme",
    ...over,
  };
}

export const digest = (body: string) => createHash("sha256").update(body).digest("hex");

/** A full entry: `body` as the owner logged it. */
export function full(
  gseq: number,
  kind: string,
  id: string | null,
  body: unknown,
  over: Partial<Incoming> = {},
): Incoming {
  const text = JSON.stringify(body);
  return {
    gseq,
    event_id: `E${gseq}`,
    kind,
    message_id: id,
    original_digest: digest(text),
    body: text,
    sender: null,
    message_created_at: null,
    redaction_reason: null,
    proposal: null,
    ...over,
  };
}

/** The message part of a creation's body. */
export function messageOf(
  id: string,
  sender: readonly [string, string],
  text: string,
  over: object = {},
) {
  return {
    id,
    thread_id: id,
    reply_to: null,
    sender: { project_id: sender[0], principal_id: sender[1] },
    sender_kind: "human",
    kind: "text",
    body: text,
    priority: "normal",
    hops: 0,
    selectors: {},
    refs: null,
    created_at: 10,
    expires_at: null,
    ...over,
  };
}

/** A creation of `id` by the owner's S1 with frozen `targets` (principal here, attention). */
export function created(
  gseq: number,
  id: string,
  targets: readonly (readonly [string, string])[] = [],
): Incoming {
  const t = targets.map(([p, a]) => ({
    principal: { project_id: ME, principal_id: p },
    attention: a,
    reason: "mentioned",
  }));
  return full(gseq, "message.created", id, {
    kind: "message.created",
    message: messageOf(id, [OWNER, "S1"], id),
    mentions: [],
    files: [],
    targets: t,
  });
}

export const deleted = (gseq: number, id: string, reason = "deleted") =>
  full(gseq, "message.deleted", id, { kind: "message.deleted", message_id: id, reason });
