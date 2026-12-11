/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Chain asks (no Rust reference): a chain rule of this project asks a linked
// project when an event happens here (a group's release is published, a
// Request is closed as Done). There is no Ticket on this side: the source is
// the group or the Request, and the ask holds nothing. Its id comes from the
// event and the rule, so a repeat of the event is the same ask and makes
// nothing. A Request made by a rule is one deeper in the chain than the
// Request that fired it; above the project's `chain_depth_max` nothing is
// sent, and the source card says why.

import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { write } from "../conn.ts";
import { StoreError } from "../error.ts";
import { immediate } from "../tx.ts";
import type { ProjectDb } from "./index.ts";
import { effectiveTx } from "./settings.ts";
import { type By, type Post, requestTx } from "./work.ts";
import { type Ask, type ChainSourceKind, getAsk, holdName, originOf } from "./work-ask.ts";
import { enqueueAsk } from "./work-ask-outbox.ts";
import { chainLineTx } from "./work-chain-lines.ts";
import { linkActive } from "./work-delegate.ts";
import { rule } from "./work-sender.ts";

/** A chain ask to send. */
export interface NewChainAsk {
  /** The link to the asked project (the rule's target). */
  link: string;
  /** The rule's id. */
  rule: string;
  /** What names the event once (`request_done:<id>`, `group_release_published:<id>`). */
  event_key: string;
  /** The group or Request the event happened to. */
  source: { kind: ChainSourceKind; id: string };
  title: string;
  /** The rule's text with the facts of the event in it. */
  text: string;
}

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * The id of the ask that rule `rule` makes for event `event`: ULID-shaped
 * (the wire takes no other), the same for the same event and rule.
 */
export function chainAskId(event: string, rule: string): string {
  const hex = createHash("sha256").update(`${event}\n${rule}`).digest("hex");
  let value = BigInt(`0x${hex.slice(0, 32)}`);
  let out = "";
  for (let i = 0; i < 26; i++) {
    out = ALPHABET[Number(value & 31n)] + out;
    value >>= 5n;
  }
  return out;
}

/** The name and the title of a source, as the asked project is told them; null when it is not here. */
function sourceTx(
  tx: Database,
  kind: ChainSourceKind,
  id: string,
): { name: string; title: string } | null {
  if (kind === "request") {
    const r = requestTx(tx, id);
    return r === null || r.id !== id ? null : { name: r.code, title: r.title };
  }
  const g = tx
    .query<{ code: string }, [string]>("SELECT code FROM request_groups WHERE id=?1")
    .get(id);
  return g === null ? null : { name: g.code, title: `Group ${g.code}` };
}

/** The depth of a source: a Request made by a chain ask has its own, anything else is 0. */
function depthOfTx(tx: Database, kind: ChainSourceKind, id: string): number {
  return kind === "request" ? (originOf(tx, id)?.depth ?? 0) : 0;
}

/** The ask `id` again, when it is the same chain ask; another one under that id is a misuse of the key. */
function sameChainAsk(tx: Database, id: string, a: NewChainAsk): Ask | null {
  const old = getAsk(tx, a.link, id);
  if (old === null) return null;
  if (
    old.ticket_id !== null ||
    old.source_kind !== a.source.kind ||
    old.source_id !== a.source.id ||
    old.rule_id !== a.rule ||
    old.event_key !== a.event_key ||
    old.title !== a.title ||
    old.text !== a.text
  ) {
    throw new StoreError({ kind: "idempotency_key_reused" });
  }
  return old;
}

/**
 * Rule `a.rule` asks the project over `a.link` for event `a.event_key` of
 * `a.source`, as `by` (the principal the rules act as), inside `tx`. The same
 * event and rule again answer with the ask made then and change nothing. Not
 * sent (and ended at once, with a line on the source card that says why) when
 * the depth would pass the project's `chain_depth_max` (`stopped`) or the link
 * is not active (`skipped`). `post`: a line in the source Request's thread.
 */
export function sendChainAskTx(
  db: ProjectDb | null,
  tx: Database,
  a: NewChainAsk,
  by: By,
  post: Post | null,
): Ask {
  const id = chainAskId(a.event_key, a.rule);
  const again = sameChainAsk(tx, id, a);
  if (again !== null) return again;
  if (a.title.trim() === "" || a.text.trim() === "") throw rule("An ask needs a title and words.");
  if (a.rule.trim() === "" || a.event_key.trim() === "")
    throw rule("A chain ask needs its rule and event.");
  const source = sourceTx(tx, a.source.kind, a.source.id);
  if (source === null) throw new StoreError({ kind: "not_found" });
  const name = tx
    .query<{ name: string }, [string]>("SELECT name FROM principals WHERE id=?1")
    .get(by.actor)?.name;
  if (name === undefined) throw new StoreError({ kind: "not_found" });
  const depth = depthOfTx(tx, a.source.kind, a.source.id) + 1;
  const max = effectiveTx(tx, "chain_depth_max");
  let outcome: "stopped" | "skipped" | null = null;
  let why = "";
  if (depth > max) {
    outcome = "stopped";
    why = `The chain stopped at the limit: rule ${a.rule} would make a Request at depth ${depth}, above chain_depth_max ${max}.`;
  } else if (!linkActive(tx, a.link)) {
    outcome = "skipped";
  }
  tx.query(
    `INSERT INTO work_asks(link_id,id,ticket_id,title,text,asker,asker_name,outcome,outcome_data,
            created_at,updated_at,source_kind,source_id,rule_id,event_key,depth)
            VALUES(?1,?2,NULL,?3,?4,?5,?6,?7,?8,?9,?9,?10,?11,?12,?13,?14)`,
  ).run(
    a.link,
    id,
    a.title,
    a.text,
    by.actor,
    name,
    outcome,
    outcome === null ? null : JSON.stringify({ depth, max }),
    by.now,
    a.source.kind,
    a.source.id,
    a.rule,
    a.event_key,
    depth,
  );
  const made = getAsk(tx, a.link, id);
  if (made === null) throw new StoreError({ kind: "not_found" });
  const peer = holdName(tx, made);
  if (outcome === "stopped") {
    chainLineTx(db, tx, made, "stopped", `${why} Nothing was sent to ${peer}.`, by, post);
    return made;
  }
  if (outcome === "skipped") {
    const text = `Rule ${a.rule} was skipped: the link to ${peer} is not active.`;
    chainLineTx(db, tx, made, "skipped", text, by, post);
    return made;
  }
  enqueueAsk(
    tx,
    a.link,
    id,
    "out",
    {
      kind: "offer",
      title: a.title,
      text: a.text,
      asker: name,
      ticket_name: source.name,
      ticket_title: source.title,
      chain: { depth, source: source.name },
    },
    by.now,
  );
  chainLineTx(db, tx, made, "sent", `Asked ${peer} by rule ${a.rule}: ${a.title}`, by, post);
  return made;
}

/** {@link sendChainAskTx} in its own transaction. */
export function workSendChainAsk(db: ProjectDb, a: NewChainAsk, by: By, post: Post | null): Ask {
  return write(db, (c) => immediate(c, (tx) => sendChainAskTx(db, tx, a, by, post)));
}
