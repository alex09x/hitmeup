/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Which catalog models an agent still offers: a pure matcher.

/** A model the agent offers; `full` is the full name an alias stands for. */
export interface OfferedModel {
  id: string;
  full?: string | undefined;
}

export interface CatalogName {
  id: string;
  aliases?: readonly string[] | undefined;
}

export interface OfferedMatch {
  /** Ids of catalog models the agent offers. */
  offered: string[];
  /** Ids of catalog models the agent does not offer. */
  gone: string[];
  /** Offered ids that match no catalog model. */
  new: string[];
}

const FAMILY_ALIASES = new Set(["opus", "sonnet", "haiku", "default"]);

/** The name without a trailing suffix such as `[1m]`. */
const base = (s: string) => s.replace(/\[[^\]]*\]$/, "");

const namesOf = (m: CatalogName) => [m.id, ...(m.aliases ?? [])];

/** The names an offered entry can stand for in the catalog. */
function targetsOf(o: OfferedModel): string[] {
  const b = base(o.id);
  if (!FAMILY_ALIASES.has(b)) return [o.id, b];
  if (o.full === undefined) return [o.id, b];
  const full = base(o.full);
  return FAMILY_ALIASES.has(full) ? [] : [full];
}

/** Split the catalog models into offered and gone by what the agent offers. */
export function matchOffered(
  catalog: readonly CatalogName[],
  offered: readonly OfferedModel[],
): OfferedMatch {
  const hits = new Set<string>();
  const unmatched: string[] = [];
  for (const o of offered) {
    const targets = targetsOf(o);
    let matched = false;
    for (const m of catalog) {
      if (namesOf(m).some((n) => targets.includes(n))) {
        hits.add(m.id);
        matched = true;
      }
    }
    if (!matched) unmatched.push(o.id);
  }
  return {
    offered: catalog.filter((m) => hits.has(m.id)).map((m) => m.id),
    gone: catalog.filter((m) => !hits.has(m.id)).map((m) => m.id),
    new: unmatched,
  };
}
