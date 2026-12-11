/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An ask outbox entry as the wire says it (no Rust reference). The store keeps
// what happened in its own words (`offer`, `message`, `ack`, `update`,
// `withdraw`); the peer is sent the zod `ask.Event` of the envelope. An entry
// that cannot be made into one is not sent and stays in the outbox with its
// reason, so nothing is lost.

import { ask as proto } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import type { AskOutbox } from "@hitmeup/store/src/project/work-ask-outbox.ts";
import { workAskThread } from "@hitmeup/store/src/project/work-ask-thread.ts";

type Json = Record<string, unknown>;

/** What to do with an entry: send `event`, or `skip` it (nothing is left to tell the peer). */
export type Wire = { event: proto.Event } | { skip: string };

function object(text: string): Json {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : {};
  } catch {
    return {};
  }
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The peer's event for outbox entry `item`; `project` is how this project names itself. Throws why it cannot be made. */
export function wireOf(db: ProjectDb, item: AskOutbox, project: string): Wire {
  const e = object(item.event);
  let raw: Json;
  switch (e.kind) {
    case "offer":
      raw = {
        kind: "offer",
        title: e.title,
        text: e.text,
        ticket: { name: e.ticket_name, title: e.ticket_title },
        asked_by: e.asker,
        project_name: project,
        // Only when there is one: a peer from before it refuses an unknown key.
        ...(typeof e.previous === "string" ? { previous: e.previous } : {}),
        // Only on an ask of a chain rule, for the same reason.
        ...(typeof e.chain === "object" && e.chain !== null ? { chain: e.chain } : {}),
      };
      break;
    case "message":
      raw = {
        kind: "message",
        message: e.id,
        author: { name: e.author, project: e.author_project },
        body: e.text,
        pos: typeof e.position === "number" ? e.position : null,
        // Only on a question of the planner: a peer from before it refuses an unknown key.
        ...(e.question === true ? { question: true } : {}),
      };
      break;
    case "ack": {
      // The asked project numbered a message of the asking one: the answer to
      // that message carried the number; this tells it once more, as the message.
      const m = workAskThread(db, item.link, item.ask).find((x) => x.id === e.id);
      if (m === undefined || m.position === null) return { skip: "the message is gone" };
      raw = {
        kind: "message",
        message: m.id,
        author: { name: m.author, project: m.author_project },
        body: m.text,
        pos: m.position,
      };
      break;
    }
    case "update": {
      const data = object(str(e.data));
      if (e.outcome === "done") {
        const result = str(data.result);
        raw = {
          kind: "done",
          commits: Array.isArray(data.commits) ? data.commits : [],
          // For a chain ask only: an older peer never gets the key.
          ...(result === "" ? {} : { result }),
        };
      } else if (e.outcome === "answered") {
        raw = { kind: "answered", text: str(data.text) };
      } else if (e.outcome === "cancelled") {
        const note = str(data.note).trim();
        raw = { kind: "cancelled", note: note === "" ? null : note };
      } else if (typeof e.state === "string") {
        raw = { kind: "state", state: e.state };
      } else {
        return { skip: "the update says nothing" };
      }
      break;
    }
    case "withdraw":
      raw = { kind: "withdraw" };
      break;
    case "order":
      raw = { kind: "order" };
      break;
    default:
      throw new Error(`The ask outbox entry ${item.seq} has no known kind.`);
  }
  const made = proto.Event.safeParse(raw);
  if (!made.success) {
    throw new Error(`The ask outbox entry ${item.seq} is not a valid event: ${made.error.message}`);
  }
  return { event: made.data };
}
