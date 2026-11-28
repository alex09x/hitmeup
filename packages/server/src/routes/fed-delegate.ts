/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `POST /fed/v1/{p}/delegations` (hitmeup-server routes/fed_delegate.rs): a
// linked project's delegation operation (offer, status, result, refusal,
// cancel), signed with the key pinned for that link instance. It is applied
// once (by its op and digest), and a line is posted where a local person
// should see it: an offer waiting for admission, a returned candidate.

import { ApiError, delegation } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { links } from "@hitmeup/store/src/project/links.ts";
import { type Post, workRequest, workTicketById } from "@hitmeup/store/src/project/work.ts";
import {
  workOutbound,
  workPeerDelegation,
  workPeerMapping,
} from "@hitmeup/store/src/project/work-delegate.ts";
import { workReceiveDelegation } from "@hitmeup/store/src/project/work-delegate-inbound.ts";
import { type Project, project as projectById } from "@hitmeup/store/src/server/projects.ts";
import type { Context } from "hono";
import { invalid } from "../errors.ts";
import { signedAnswer } from "../fed/answers.ts";
import { canonicalId } from "../fed/keys.ts";
import { parseKeys } from "../fed/link-code.ts";
import { check } from "../fed/net.ts";
import { notify } from "../hub.ts";
import { chatBy } from "../messaging/chat.ts";
import { getProjectDb } from "../projects.ts";
import { type AppState, now } from "../state.ts";
import { line } from "../work/core.ts";
import { refusalPost } from "../work/delegation.ts";
import { asAgent } from "../work/runs-view.ts";
import { signedBody } from "./fed.ts";

/** A line as `actor` into group `chatId`, or null when the actor may not post there (`skip` codes). */
function lineOrNone(
  st: AppState,
  project: Project,
  db: ProjectDb,
  actor: string,
  chatId: string,
  thread: string | null,
  body: string,
  skip: readonly string[],
  t: number,
): Post | null {
  const ip = asAgent(project, db, actor);
  if (ip === null) return null;
  try {
    return line(ip, chatBy(ip, "group", chatId), thread, body, st.msgLimits, t);
  } catch (e) {
    if (e instanceof ApiError && skip.includes(e.code)) return null;
    throw e;
  }
}

/** `POST /fed/v1/{p}/delegations`. */
export async function receive(c: Context, st: AppState): Promise<Response> {
  const { raw, v, path } = await signedBody(c);
  const shaped = delegation.EnvelopeShape.safeParse(v);
  if (!shaped.success) throw invalid("This is not a signed delegation envelope.");
  const wire = shaped.data;
  if ([wire.from, wire.to, wire.link, wire.id, wire.ticket_id].some((s) => !canonicalId(s))) {
    throw invalid("Delegation identifiers must be canonical.");
  }
  const why = delegation.envelopeError(wire);
  if (why !== undefined) throw invalid(why);
  const project = projectById(st.db, c.req.param("p") ?? "");
  if (project === null) throw ApiError.addressNotFound("project");
  if (wire.to !== project.id) throw ApiError.addressNotFound("the receiving project");
  const db = getProjectDb(st.projects, project.id);
  const link = links(db).find((l) => l.id === wire.link && l.peer_project_id === wire.from);
  if (link === undefined) throw ApiError.addressNotFound("this link instance");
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
  let post: Post | null = null;
  if (link.state === "active") {
    const ev = wire.event;
    if (ev.kind === "offer") {
      const map = workPeerMapping(db, link.id, wire.mapping);
      const prior = workPeerDelegation(db, link.id, wire.id);
      if (map !== null) {
        const r =
          prior?.request_id === null || prior === null ? null : workRequest(db, prior.request_id);
        post = lineOrNone(
          st,
          project,
          db,
          map.owner,
          map.chat_id,
          r?.thread_id ?? null,
          `Delegated work from ${link.alias} waits for local admission.`,
          ["scope.forbidden", "scope.owner_lacks_rights", "address.not_found"],
          t,
        );
      }
    } else if (ev.kind === "result") {
      const tk = workTicketById(db, wire.ticket_id);
      const d = workOutbound(db, wire.ticket_id);
      if (
        tk !== null &&
        d !== null &&
        d.id === wire.id &&
        d.link_id === link.id &&
        d.generation === wire.generation
      ) {
        post = lineOrNone(
          st,
          project,
          db,
          d.actor,
          tk.chat_id,
          tk.thread_id,
          `${tk.code}#${tk.n}: ${link.alias} returned a candidate. It waits for an origin check.`,
          ["scope.forbidden", "scope.owner_lacks_rights"],
          t,
        );
      }
    } else if (ev.kind === "refused") {
      post = refusalPost(
        project,
        db,
        [link.id, wire.id, wire.generation],
        ev.reason,
        st.msgLimits,
        t,
      );
    }
  }
  const result = workReceiveDelegation(
    db,
    {
      link: link.id,
      id: wire.id,
      op: wire.op,
      digest: new TextEncoder().encode(ver.digest),
      generation: wire.generation,
      ticket: wire.ticket_id,
      revision: wire.ticket_rev,
      mapping: wire.mapping,
      base: wire.expected_base,
      event: JSON.stringify(wire.event),
      kind: wire.event.kind,
    },
    post,
    t,
  );
  if (result.changed) notify(st.hub, db.projectId);
  return c.json(
    signedAnswer(
      db,
      ver,
      {
        project: project.id,
        link: link.id,
        op: wire.op,
        id: wire.id,
        generation: wire.generation,
        outcome: result.outcome,
        reason: result.reason,
      },
      t,
    ),
  );
}
