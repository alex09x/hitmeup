/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Sending a project's ask outbox to its peers (no Rust reference; the shape is
// fed/delegation.ts): each due operation is signed and POSTed to the peer's
// `/fed/v1/{peer}/asks`; it is marked sent only on a signed acknowledgement of
// exactly that operation, and what the acknowledgement carries (the Request
// the peer made, the number of a message) is applied here first. Anything
// else, an unreachable peer, an answer of another operation, a refusal of the
// transport, leaves it in the outbox to be sent again later; the outbox is in
// the project database, so a restart loses nothing.

import { ask as proto } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { links } from "@hitmeup/store/src/project/links.ts";
import { workAskById } from "@hitmeup/store/src/project/work-ask.ts";
import {
  type AskOutbox,
  workAskDue,
  workAskFailed,
  workAskSent,
  workAskStart,
} from "@hitmeup/store/src/project/work-ask-outbox.ts";
import { workReceiveAskUpdate } from "@hitmeup/store/src/project/work-ask-receive.ts";
import { workReceiveAskAck } from "@hitmeup/store/src/project/work-ask-thread.ts";
import type { Project } from "@hitmeup/store/src/server/projects.ts";
import { notify } from "../hub.ts";
import { type AppState, now } from "../state.ts";
import { ownerAnswer } from "./answers.ts";
import { askerLine } from "./ask-line.ts";
import { plainOffer } from "./ask-old-peer.ts";
import { wireOf } from "./ask-wire.ts";
import { current } from "./keys.ts";
import { Failed, postSigned } from "./net.ts";

/** How many times one pass looks for entries made due by the ones it just sent. */
const ROUNDS = 16;

/** The note an old peer gets for an answer: it fits the note limit. */
function oldPeerNote(text: string): string {
  const note = `Answered without work: ${text.trim()}`;
  return [...note].slice(0, proto.NOTE_MAX).join("");
}

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Deliver what is due in `db`'s ask outbox. */
export async function pushAsks(st: AppState, project: Project, db: ProjectDb): Promise<void> {
  for (let round = 0; round < ROUNDS; round++) {
    let items: AskOutbox[];
    try {
      items = workAskDue(db, now(st));
    } catch (e) {
      console.warn("could not read ask outbox:", e);
      return;
    }
    let sent = 0;
    for (const item of items) {
      try {
        if (!workAskStart(db, item.seq, now(st))) continue;
      } catch (e) {
        console.warn("could not start ask delivery:", e);
        continue;
      }
      try {
        await deliver(st, project, db, item);
        sent += 1;
      } catch (e) {
        // It stays in the outbox and is sent again later.
        const f = e instanceof Failed ? e : new Failed(why(e));
        try {
          workAskFailed(
            db,
            item.seq,
            f.why,
            f.retryAfterS === null ? null : f.retryAfterS * 1000,
            now(st),
          );
        } catch (x) {
          console.warn("could not record ask delivery failure:", x);
        }
      }
    }
    if (sent === 0) return;
  }
}

/** One outbox entry sent, acknowledged and applied, then marked sent. Throws why not. */
async function deliver(
  st: AppState,
  project: Project,
  db: ProjectDb,
  item: AskOutbox,
): Promise<void> {
  const w = wireOf(db, item, project.name);
  // Sent is for what the peer acknowledged only: an entry that cannot be told
  // stays in the outbox with its reason and is looked at again later.
  if ("skip" in w) throw new Failed(`Not sent: ${w.skip}.`);
  const t = now(st);
  const link = links(db).find((l) => l.id === item.link && l.state === "active");
  if (link === undefined) throw new Failed("The link of this ask ended.");
  const remote = link.peer_link_id;
  if (remote === null) throw new Failed("The peer has no link instance.");
  const [keyId, seed] = current(db, t);
  const send = (event: proto.Event) => {
    const env = proto.Envelope.safeParse({
      from: db.projectId,
      to: link.peer_project_id,
      link: remote,
      op: item.seq,
      ask: item.ask,
      event,
    });
    if (!env.success) throw new Failed(`The ask operation is not valid: ${env.error.message}`);
    return postSigned(
      st.egress,
      link.peer_url,
      link.peer_project_id,
      "asks",
      env.data,
      keyId,
      seed,
      t,
    );
  };
  let event = w.event;
  let history: proto.Event[] = [];
  let posted: Awaited<ReturnType<typeof send>>;
  try {
    posted = await send(event);
  } catch (e) {
    // A peer from before `answered` refuses the envelope itself: the end is
    // told in the words it knows (a cancel whose note is the answer), so the
    // link and the entries behind it are not stuck.
    if (!(e instanceof Failed) || !e.why.includes(proto.OLD_PEER_REFUSAL)) throw e;
    if (event.kind === "answered") {
      event = { kind: "cancelled", note: oldPeerNote(event.text) };
    } else if (event.kind === "offer" && event.previous !== undefined) {
      // A peer from before the objection does not know `previous`: the earlier
      // messages go in the text of an ordinary ask, so it still sees the history.
      const plain = plainOffer(db, item.link, item.ask, event);
      event = plain.offer;
      history = plain.messages;
    } else {
      throw e;
    }
    posted = await send(event);
  }
  // Messages that did not fit the text of the plain offer follow it in order;
  // a failure leaves the entry in the outbox, and a repeat changes nothing.
  for (const m of history) {
    const r = await send(m);
    let a: Record<string, unknown>;
    try {
      a = ownerAnswer(r, link.peer_keys);
    } catch (e) {
      throw new Failed(why(e));
    }
    const k = proto.Ack.safeParse(a);
    if (!k.success || k.data.ask !== item.ask || k.data.outcome === "refused") {
      throw new Failed("The peer did not take the earlier messages of this ask.");
    }
  }
  let answer: Record<string, unknown>;
  try {
    answer = ownerAnswer(posted, link.peer_keys);
  } catch (e) {
    throw new Failed(why(e));
  }
  const ack = proto.Ack.safeParse(answer);
  if (
    !ack.success ||
    ack.data.project !== link.peer_project_id ||
    ack.data.link !== remote ||
    ack.data.op !== item.seq ||
    ack.data.ask !== item.ask
  ) {
    throw new Failed("The peer did not acknowledge this ask operation.");
  }
  apply(st, project, db, item, event, ack.data);
  workAskSent(db, item.seq, now(st));
  notify(st.hub, db.projectId);
}

/** What the acknowledgement `ack` of `event` tells this side. Throws when it should have said more. */
function apply(
  st: AppState,
  project: Project,
  db: ProjectDb,
  item: AskOutbox,
  event: proto.Event,
  ack: proto.Ack,
): void {
  const t = now(st);
  if (event.kind === "offer") {
    const a = workAskById(db, item.link, item.ask);
    if (a === null) return;
    if (ack.outcome === "applied") {
      if (ack.request === null) throw new Failed("The peer did not name the Request it made.");
      workReceiveAskUpdate(
        db,
        {
          link: item.link,
          id: item.ask,
          request: ack.request.code,
          // The Request may have moved already (an earlier answer was lost):
          // what the peer told since stays.
          state: a.peer_state === null ? "inbox" : null,
          outcome: null,
          data: null,
        },
        null,
        t,
      );
      return;
    }
    // The peer will not take this ask: it ends, and the Ticket is free of it.
    const note = ack.reason ?? "The project did not take the ask.";
    workReceiveAskUpdate(
      db,
      {
        link: item.link,
        id: item.ask,
        request: null,
        state: null,
        outcome: "cancelled",
        data: JSON.stringify({ note }),
      },
      askerLine(st, project, db, a, t),
      t,
    );
  } else if (event.kind === "message" && item.direction === "out" && ack.outcome === "applied") {
    if (ack.pos === null) throw new Failed("The peer did not number the message.");
    workReceiveAskAck(db, item.link, item.ask, event.message, ack.pos);
  }
}
