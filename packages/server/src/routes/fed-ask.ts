/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `POST /fed/v1/{p}/asks` (no Rust reference; the shape is fed_delegate.ts): a
// linked project's operation of an ask (offer, message, state, outcome,
// withdraw), signed with the key pinned for that link instance. Nothing is
// read before the sender is known; nothing is applied before the signature
// and the link are checked: a bad signature, an unknown or inactive link, or
// a project that is not this one is refused and changes nothing. The answer
// is signed for exactly the operation it answers.

import { ApiError, ask as proto } from "@hitmeup/proto";
import { links } from "@hitmeup/store/src/project/links.ts";
import { project as projectById } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { invalid } from "../errors.ts";
import { signedAnswer } from "../fed/answers.ts";
import { applyAsk } from "../fed/ask-inbound.ts";
import { canonicalId } from "../fed/keys.ts";
import { parseKeys } from "../fed/link-code.ts";
import { check } from "../fed/net.ts";
import { notify } from "../hub.ts";
import { getProjectDb } from "../projects.ts";
import { type AppState, now } from "../state.ts";
import { signedBody } from "./fed.ts";

/** `POST /fed/v1/{p}/asks`. */
export async function receive(c: Context, st: AppState): Promise<Response> {
  const { raw, v, path } = await signedBody(c);
  const shaped = proto.Envelope.safeParse(v);
  if (!shaped.success) throw invalid("This is not a signed ask envelope.");
  const wire = shaped.data;
  if ([wire.from, wire.to, wire.link].some((s) => !canonicalId(s))) {
    throw invalid("Ask identifiers must be canonical.");
  }
  const project = projectById(st.db, c.req.param("p") ?? "");
  if (project === null) throw ApiError.addressNotFound("project");
  if (wire.to !== project.id) throw ApiError.addressNotFound("the receiving project");
  const db = getProjectDb(st.projects, project.id);
  const link = links(db).find((l) => l.id === wire.link && l.peer_project_id === wire.from);
  if (link === undefined) throw ApiError.addressNotFound("this link instance");
  // Before the signature is checked, which spends its nonce: a link that
  // ended takes nothing, not even a nonce.
  if (link.state !== "active") throw ApiError.addressNotFound("an active link instance");
  let pinned: [string, Uint8Array][] = [];
  try {
    pinned = parseKeys(JSON.parse(link.peer_keys));
  } catch {
    pinned = [];
  }
  const ver = check(
    st,
    path,
    c.req.raw.headers,
    raw,
    (id) => pinned.find(([k]) => k === id)?.[1] ?? null,
  );
  const t = now(st);
  const r = applyAsk(st, project, db, link, wire, t);
  if (r.changed) notify(st.hub, db.projectId);
  return c.json(
    signedAnswer(
      db,
      ver,
      {
        project: project.id,
        link: link.id,
        op: wire.op,
        ask: wire.ask,
        outcome: r.outcome,
        reason: r.reason,
        pos: r.pos,
        request: r.request,
      },
      t,
    ),
  );
}
