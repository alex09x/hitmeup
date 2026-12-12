/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The merges of a plan review approve: groups of plan entries (from 1)
// combined into one Ticket each, so a chain with nothing beside it is built
// in one pass. The merged entry takes the place and the profile of its first
// member; its title and text join the members' in order, its criteria are
// their union, and it waits for what they waited for, apart from each other.
// Every other entry is renumbered for the shorter plan.

import { type planReview, shape, TITLE_MAX } from "@hitmeup/proto";

/** A plan entry as the draft stores it. */
export type Entry = shape.PlanTicket;

const unique = <T>(xs: T[]): T[] => [...new Set(xs)];

/** The members' titles in order, as the merged entry's title. */
const joinedTitle = (members: Entry[]): string => members.map((e) => e.title).join("; ");

/** The first group whose joined title is over the plan title limit, as the reason to refuse it. */
function titleError(entries: Entry[], groups: number[][]): string | null {
  for (const g of groups) {
    const length = [...joinedTitle(g.map((t) => entries[t - 1] as Entry))].length;
    if (length > TITLE_MAX)
      return `The merge of entries ${g.join(", ")} joins their titles into ${length} characters, over the title limit of ${TITLE_MAX}. Send the result again with a smaller group or without that merge.`;
  }
  return null;
}

/** The first group fault against a plan of `entries`: an entry outside it, an entry twice, a short group, mixed profiles. */
function groupError(entries: Entry[], groups: number[][]): string | null {
  const seen = new Set<number>();
  for (const g of groups) {
    if (g.length < 2)
      return "A merge group names fewer than two entries. Send the result again with two or more.";
    for (const t of g) {
      if (t < 1 || t > entries.length)
        return `A merge names entry ${t}, but the plan has ${entries.length}. Send the result again with a right number.`;
      if (seen.has(t))
        return `A merge names entry ${t} twice. Send the result again with each entry in one group once.`;
      seen.add(t);
    }
    const first = entries[(g[0] as number) - 1] as Entry;
    const other = g.find((t) => entries[t - 1]?.profile !== first.profile);
    if (other !== undefined)
      return `A merge joins entry ${g[0]} (profile ${first.profile}) and entry ${other} (profile ${entries[other - 1]?.profile}); only entries of one profile merge. Send the result again without that group.`;
  }
  return null;
}

/** The entries of one merged group (in plan order) as one entry, with blocked_by still in old numbers. */
function joined(members: Entry[]): Entry {
  const first = members[0] as Entry;
  return {
    title: joinedTitle(members),
    text: members
      .map((e) => e.text ?? "")
      .filter((t) => t.trim() !== "")
      .join("\n\n"),
    criteria: unique(members.flatMap((e) => e.criteria)),
    profile: first.profile,
    blocked_by: unique(members.flatMap((e) => e.blocked_by ?? [])),
    waits_for: unique(members.flatMap((e) => e.waits_for ?? [])),
  };
}

/**
 * The plan `entries` with each merge of `list` applied, or the reason the
 * merges cannot be applied (the result is then invalid and the plan stays).
 */
export function mergePlan(entries: Entry[], list: planReview.PlanMerge[]): Entry[] | string {
  if (list.length === 0) return entries;
  const groups = list.map((m) => [...m.tickets].sort((a, b) => a - b));
  const fault = groupError(entries, groups) ?? titleError(entries, groups);
  if (fault !== null) return fault;
  // The first member of each entry's group (the entry itself when not merged).
  const leader = entries.map((_, i) => i + 1);
  for (const g of groups) for (const t of g) leader[t - 1] = g[0] as number;
  const renumber = new Map<number, number>();
  let next = 0;
  for (const [i, l] of leader.entries()) if (l === i + 1) renumber.set(i + 1, ++next);
  const at = (old: number) => renumber.get(leader[old - 1] as number) as number;
  const out: Entry[] = [];
  for (const [i, l] of leader.entries()) {
    if (l !== i + 1) continue;
    const g = groups.find((x) => x[0] === i + 1);
    const e =
      g === undefined ? (entries[i] as Entry) : joined(g.map((t) => entries[t - 1] as Entry));
    const self = at(i + 1);
    const blocked_by = unique((e.blocked_by ?? []).map(at)).filter((b) => b !== self);
    out.push({ ...e, blocked_by });
  }
  const error = shape.planError(out);
  if (error === undefined) return out;
  const names = groups.map((g) => g.join(", ")).join("; ");
  return error.includes("cycle")
    ? `The merge of entries ${names} makes a dependency cycle (${error}) Send the result again without that merge.`
    : `The merge of entries ${names} breaks a plan rule: ${error} Send the result again with another merge.`;
}

/** The merges of an approve as journal text. */
export const mergeText = (list: planReview.PlanMerge[]): string =>
  list
    .map((m) => {
      const g = [...m.tickets].sort((a, b) => a - b);
      return ` Merged Tickets ${g.join(", ")} into one Ticket at the place of ${g[0]}.`;
    })
    .join("");
