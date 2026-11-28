/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The fields of a board item a comment can anchor in (hitmeup-store
// project/work_comments/fields.rs): their text now and the version each is
// bound to (a comment's anchor holds only while its field is at that
// version).

import type { Database } from "bun:sqlite";
import { StoreError } from "../error.ts";
import { requestTx, ticketTx } from "./work.ts";

/** Which kind of board item. */
export type Kind = "request" | "ticket";

/** The commentable fields: their text and binding, by key (kept in key order, as Rust's BTreeMap). */
export interface Fields {
  text: Map<string, string>;
  versions: Map<string, string>;
}

/** Parse stored JSON; a bad one is `invalid`, as serde's error. */
export function parse<T>(s: string): T {
  try {
    return JSON.parse(s) as T;
  } catch (e) {
    throw new StoreError({ kind: "invalid", message: (e as Error).message });
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : null);
const notFound = () => new StoreError({ kind: "not_found" });

/** A Map in key order (by code units: keys are ASCII; a Map's keys never repeat). */
const sorted = (m: Map<string, string>) => new Map([...m].sort(([a], [b]) => (a < b ? -1 : 1)));

/** The commentable fields of item `id` now. */
export function currentFields(c: Database, kind: Kind, id: string): Fields {
  const f: Fields = { text: new Map(), versions: new Map() };
  const add = (key: string, value: string, binding: string) => {
    if (value === "") return;
    f.text.set(key, value);
    f.versions.set(key, binding);
  };
  if (kind === "request") {
    const r = requestTx(c, id);
    if (r === null) throw notFound();
    const binding = `spec.${r.spec_rev}`;
    if (r.spec !== null) add("spec", r.spec, binding);
    const plan = c
      .query<{ plan: string | null }, [string]>(
        "SELECT plan FROM work_shapes WHERE request_id=?1 AND status='draft'",
      )
      .get(id)?.plan;
    if (plan !== null && plan !== undefined) {
      parse<Record<string, unknown>[]>(plan).forEach((t, i) => {
        const prefix = `plan.${i + 1}`;
        for (const what of ["title", "text"]) {
          const v = str(t[what]);
          if (v !== null) add(`${prefix}.${what}`, v, binding);
        }
        const criteria = Array.isArray(t.criteria) ? t.criteria : [];
        criteria.forEach((v, j) => {
          const s = str(v);
          if (s !== null) add(`${prefix}.criterion.${j + 1}`, s, binding);
        });
      });
    }
  } else {
    const t = ticketTx(c, id);
    if (t === null) throw notFound();
    const textRev = c
      .query<{ r: number }, [string]>("SELECT comment_text_rev AS r FROM work_tickets WHERE id=?1")
      .get(id)?.r;
    if (textRev === undefined)
      throw new StoreError({ kind: "sqlite", message: "Query returned no rows" });
    add("ticket.text", t.text, `text.${textRev}`);
    for (const criterion of parse<Record<string, unknown>[]>(t.criteria)) {
      const key = str(criterion.id);
      const value = str(criterion.text);
      if (key !== null && value !== null)
        add(`criterion.${key}`, value, `criteria.${t.criteria_rev}`);
    }
    const build = t.candidate_id ?? t.accepted_candidate_id;
    if (build !== null) {
      const report = c
        .query<{ r: string | null }, [string, string]>(
          "SELECT report AS r FROM work_runs WHERE id=?1 AND ticket_id=?2",
        )
        .get(build, id)?.r;
      if (report !== null && report !== undefined) add("report", report, build);
      const review = c
        .query<{ id: string; verdict: string }, [string, string]>(
          `SELECT id,verdict FROM work_runs WHERE ticket_id=?1 AND candidate_id=?2
                     AND purpose='review' AND state='done' AND verdict IS NOT NULL ORDER BY fence DESC LIMIT 1`,
        )
        .get(id, build);
      if (review !== null) {
        const v = parse<{ findings?: unknown }>(review.verdict);
        const findings = Array.isArray(v?.findings) ? v.findings : [];
        findings.forEach((finding: { text?: unknown }, i) => {
          const text = str(finding?.text);
          if (text !== null) add(`finding.${i + 1}`, text, review.id);
        });
      }
    }
  }
  return { text: sorted(f.text), versions: sorted(f.versions) };
}
