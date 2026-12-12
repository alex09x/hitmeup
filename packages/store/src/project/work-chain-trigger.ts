/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The two events that fire a project's chain rules (no Rust reference): a
// group's release is published, and a Request moves to done. Both run inside
// the transaction of the event, so a crash leaves the event and its asks
// together or neither. For each rule of the project with the event, the facts
// of the event fill the rule's text and the chain asks the linked project
// (`sendChainAskTx`). The ask id comes from the event and the rule: an event
// that is evaluated again (a repeat, a restart) finds its asks made and does
// nothing. With no rules nothing is sent and nothing is written.

import type { Database } from "bun:sqlite";
import { chain } from "@hitmeup/proto";
import { effectiveTx } from "./settings.ts";
import type { By } from "./work.ts";
import { type ChainSourceKind, getAsk } from "./work-ask.ts";
import { chainResultTx } from "./work-ask-answer.ts";
import { chainAskId, sendChainAskTx } from "./work-chain-ask.ts";
import { cut } from "./work-chain-lines.ts";

/** The longest title of an ask, in characters. */
const TITLE_MAX = 120;

/** The link whose peer is named `name` (its alias, else the peer's name); an active one first. */
function linkNamed(tx: Database, name: string): string | null {
  return (
    tx
      .query<{ id: string }, [string]>(
        `SELECT id FROM links WHERE lower(coalesce(alias,peer_name))=lower(?1)
          ORDER BY (state='active' AND peer_link_id IS NOT NULL) DESC, created_at DESC, id LIMIT 1`,
      )
      .get(name)?.id ?? null
  );
}

/** The first of `ids` that is a principal here with a name: the one the rules act as. */
function actorOf(tx: Database, ids: (string | null | undefined)[]): string | null {
  for (const id of ids) {
    if (id === null || id === undefined) continue;
    const p = tx.query<{ id: string }, [string]>("SELECT id FROM principals WHERE id=?1").get(id);
    if (p !== null) return p.id;
  }
  return null;
}

/** What one event is: its name, its source card, its facts and who it is made by. */
interface Event {
  name: chain.ChainEvent;
  key: string;
  source: { kind: ChainSourceKind; id: string };
  /** What the ask is titled after: the card's own name. */
  label: string;
  facts: chain.ChainFacts;
  by: By;
}

/** Evaluate the rules of the project for event `e`, inside `tx`. */
function fire(tx: Database, e: Event): void {
  const rules = effectiveTx(tx, "chain_rules").filter((r) => r.event === e.name);
  for (const r of rules) {
    const link = linkNamed(tx, r.link);
    if (link === null) continue;
    // The ask of this event and rule exists: the event is evaluated again.
    if (getAsk(tx, link, chainAskId(e.key, r.id)) !== null) continue;
    const title = cut(`${r.id}: ${e.label}`, TITLE_MAX);
    const text = chain.renderChainText(r.text, e.facts).trim();
    sendChainAskTx(
      null,
      tx,
      {
        link,
        rule: r.id,
        event_key: e.key,
        source: e.source,
        title,
        text: text === "" ? title : text,
      },
      e.by,
      null,
    );
  }
}

/** Whether the project has a rule for `event` at all (the cheap way out of every event). */
function hasRules(tx: Database, event: chain.ChainEvent): boolean {
  return effectiveTx(tx, "chain_rules").some((r) => r.event === event);
}

/**
 * Request `request` moved to done at `now`: fire the rules on `request_done`.
 * Call it after the move was logged (the last note is part of {result}).
 */
export function chainRequestDoneTx(tx: Database, request: string, now: number): void {
  if (!hasRules(tx, "request_done")) return;
  const r = tx
    .query<{ id: string; code: string; title: string; created_by: string }, [string]>(
      "SELECT id, code, title, created_by FROM work_requests WHERE id=?1",
    )
    .get(request);
  if (r === null) return;
  const last = tx
    .query<{ actor_id: string }, [string]>(
      "SELECT actor_id FROM work_log WHERE item_kind='request' AND item_id=?1 ORDER BY seq DESC LIMIT 1",
    )
    .get(request);
  const actor = actorOf(tx, [last?.actor_id, r.created_by]);
  if (actor === null) return;
  fire(tx, {
    name: "request_done",
    key: `request_done:${r.id}`,
    source: { kind: "request", id: r.id },
    label: r.title,
    facts: { request: `${r.code}: ${r.title}`, result: chainResultTx(tx, r.id) },
    by: { actor, role: null, now },
  });
}

/**
 * The release of group `group` was published at `now`: fire the rules on
 * `group_release_published`. `changelog` is the group's release note.
 */
export function chainReleasePublishedTx(
  tx: Database,
  group: string,
  changelog: string,
  now: number,
): void {
  if (!hasRules(tx, "group_release_published")) return;
  const g = tx
    .query<
      {
        id: string;
        code: string;
        created_by: string;
        release_tag: string | null;
        release_url: string | null;
        release_repo: string | null;
        merge_sha: string | null;
      },
      [string]
    >(
      `SELECT id, code, created_by, release_tag, release_url, release_repo, merge_sha
         FROM request_groups WHERE id=?1`,
    )
    .get(group);
  if (g === null) return;
  const first = tx
    .query<{ created_by: string }, [string]>(
      `SELECT r.created_by AS created_by FROM request_group_items i
         JOIN work_requests r ON r.id=i.request_id WHERE i.group_id=?1
        ORDER BY i.position, i.request_id LIMIT 1`,
    )
    .get(group);
  const actor = actorOf(tx, [g.created_by, first?.created_by]);
  if (actor === null) return;
  fire(tx, {
    name: "group_release_published",
    key: `group_release_published:${g.id}`,
    source: { kind: "group", id: g.id },
    label: `Group ${g.code}${g.release_tag === null ? "" : ` ${g.release_tag}`}`,
    facts: {
      tag: g.release_tag,
      commit: g.merge_sha,
      release_url: g.release_url,
      changelog,
      repo: g.release_repo,
    },
    by: { actor, role: null, now },
  });
}

/**
 * The release of train `train` was published at `now`: fire the rules on
 * `group_release_published` once for the train, with the train's CHANGELOG
 * section. The card the ask comes from is the train's oldest member group.
 */
export function chainTrainPublishedTx(
  tx: Database,
  train: string,
  changelog: string,
  now: number,
): void {
  if (!hasRules(tx, "group_release_published")) return;
  const t = tx
    .query<
      { seq: number; tag: string | null; release_url: string | null; release_repo: string | null },
      [string]
    >("SELECT seq, tag, release_url, release_repo FROM release_trains WHERE id=?1")
    .get(train);
  const members = tx
    .query<{ id: string; created_by: string; merge_sha: string | null }, [string]>(
      "SELECT id, created_by, merge_sha FROM request_groups WHERE train_id=?1 ORDER BY seq",
    )
    .all(train);
  const first = members[0];
  if (t === null || first === undefined) return;
  const actor = actorOf(
    tx,
    members.map((g) => g.created_by),
  );
  if (actor === null) return;
  fire(tx, {
    name: "group_release_published",
    key: `group_release_published:train:${train}`,
    source: { kind: "group", id: first.id },
    label: `Release train t${t.seq}${t.tag === null ? "" : ` ${t.tag}`}`,
    facts: {
      tag: t.tag,
      commit: members[members.length - 1]?.merge_sha ?? null,
      release_url: t.release_url,
      changelog,
      repo: t.release_repo,
    },
    by: { actor, role: null, now },
  });
}
