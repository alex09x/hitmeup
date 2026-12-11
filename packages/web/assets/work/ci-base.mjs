/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el, anchor, commitId, journalTime} from "./ui.mjs";

// The CI state of the base branch of each repository that has reported, from
// `base_ci` of the board data: a green marker with its commit, or a red one
// with the first red commit, then for both the source (the stand's main check
// or GitHub), when it changed, the log link and, when red, the fix Request.
// An older server sends no field: nothing.
const SOURCES = {stand: "stand check", github: "GitHub"};

export function ciBaseLines(data, ctx) {
  const host = el("div", "stack ci-base");
  host.dataset.key = "ci-base";
  for (const b of data.base_ci || []) {
    const where = b.repo + " " + b.branch;
    const red = b.state === "red";
    const line = el("p", "note ci-base__line " + (red ? "ci-base--red" : "ci-base--green"),
      (red ? "● CI is red on " : "● CI is green on ") + where);
    line.dataset.state = red ? "red" : "green";
    const commit = commitId(red ? b.first_red_sha || b.head_sha : b.head_sha);
    if (commit) line.append(red ? " since " : " at ", commit);
    if (b.source) line.append(" · ", el("span", "ci-base__source", SOURCES[b.source] || b.source));
    const when = b.changed_at ? journalTime(b.changed_at) : null;
    if (when) line.append(" · ", when);
    if (red && b.run_url) line.append(" · ", anchor("failed run", b.run_url, "ci-base__run"));
    if (b.log_url) line.append(" · ", anchor("log", b.log_url, "ci-base__log"));
    if (red && b.request) {
      const href = ctx?.link ? ctx.link({project: ctx.project, request: b.request}) : "#";
      line.append(" · fix ", anchor(b.request, href, "ci-base__request"));
    }
    host.append(line);
  }
  return host;
}
