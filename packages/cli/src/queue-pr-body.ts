/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The description of the PR that hitmeup opens for a Ticket: where it comes
// from (issue, Request, Ticket), what it does, and how it lands. A line whose
// data the hand-off does not carry is left out.

import { at } from "./json.ts";

type Obj = Record<string, unknown>;

const str = (q: Obj, key: string): string | undefined => {
  const v = at(q, key);
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
};
const num = (q: Obj, key: string): number | undefined => {
  const v = at(q, key);
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : undefined;
};

export const PR_LAST_LINE = "Opened by hitmeup; lands when required checks are green";

/** The body of a Ticket's PR from its hand-off `q`. */
export function pullBody(q: Obj): string {
  const issue = num(q, "issue");
  const url = str(q, "issue_url");
  const [code, name] = [str(q, "request_code"), str(q, "name")];
  const [n, count] = [num(q, "ticket_n"), num(q, "ticket_count")];
  const lines: Array<string | undefined> = [
    issue !== undefined ? `Issue: #${issue}${url !== undefined ? ` ${url}` : ""}` : undefined,
    code !== undefined ? `Request: ${code}` : undefined,
    name !== undefined ? `Ticket: ${name}` : undefined,
    n !== undefined && count !== undefined ? `Ticket ${n} of ${count}` : undefined,
  ];
  const head = lines.filter((l): l is string => l !== undefined).join("\n");
  const text = str(q, "text");
  return [head, text, PR_LAST_LINE].filter((p) => p !== undefined && p !== "").join("\n\n");
}
