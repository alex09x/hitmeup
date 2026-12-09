/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The waiting item of a Request made from an issue by an author the project
// does not trust: it waits for the owner or an admin to approve or reject it.
// Only the author, the number and the link are shown; the text stays unread.

import type { Request } from "@hitmeup/store/src/project/work.ts";
import { type InProject, isAdmin } from "../projects.ts";
import { type Waits, waits } from "./work-board-parts.ts";

export function pendingIssueWait(ip: InProject, hmu: string, r: Request): Waits {
  const may = isAdmin(ip.me);
  const why = "External author, waits for approval.";
  const run = may
    ? [`request approve ${r.code} --if-rev ${r.rev}`, `request reject ${r.code} --if-rev ${r.rev}`]
    : [];
  const w = waits(hmu, ["request", r.code, r.title], r.updated_at, why, run);
  w.item.external = true;
  w.item.issue_author = r.issue_author;
  w.item.issue_url = r.issue_url;
  w.item.issue_number = r.issue_number;
  w.item.rev = r.rev;
  w.item.may_decide = may;
  return w;
}
