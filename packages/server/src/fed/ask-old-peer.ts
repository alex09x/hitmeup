/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// An objection for a peer from before `previous`: it cannot start the thread
// with the old messages, so they go in the words of the ask itself.

import type { ask as proto } from "@hitmeup/proto";
import { TEXT_MAX } from "@hitmeup/proto/src/shape-limits.ts";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { workAskThread } from "@hitmeup/store/src/project/work-ask-thread.ts";

type Offer = Extract<proto.Event, { kind: "offer" }>;

type Message = Extract<proto.Event, { kind: "message" }>;

/** What an old peer is sent: the ordinary offer, then the earlier messages (when they did not fit its text). */
export interface Plain {
  offer: Offer;
  messages: Message[];
}

/**
 * `offer` without its reference. When the earlier messages of thread `ask` and
 * the new text fit one text, they come first in it, oldest first. Otherwise the
 * text stays the new ask as it is and every earlier message follows as a thread
 * message, oldest first, so none is cut.
 */
export function plainOffer(db: ProjectDb, link: string, ask: string, offer: Offer): Plain {
  const { previous: _, ...plain } = offer;
  const thread = workAskThread(db, link, ask);
  if (thread.length === 0) return { offer: plain, messages: [] };
  const lines = thread.map(
    (m) => `${m.author}${m.author_project ? ` (${m.author_project})` : ""}: ${m.text}`,
  );
  const head = "Earlier in this conversation (the peer does not know objections):\n";
  const tail = `\n\nNew ask:\n${offer.text}`;
  const text = `${head}${lines.join("\n")}${tail}`;
  if ([...text].length <= TEXT_MAX) return { offer: { ...plain, text }, messages: [] };
  const messages = thread.map(
    (m): Message => ({
      kind: "message",
      message: m.id,
      author: { name: m.author, project: m.author_project ?? offer.project_name },
      body: m.text,
      pos: null,
    }),
  );
  return { offer: plain, messages };
}
