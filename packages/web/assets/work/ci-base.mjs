/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */
import {el, anchor, commitId} from "./ui.mjs";

// The CI state of the base branch of each repository that has reported, from
// `base_ci` of the board data: a green marker, or a red one with the first red
// commit and the link to the failed run. An older server sends no field: nothing.
export function ciBaseLines(data) {
  const host = el("div", "stack ci-base");
  host.dataset.key = "ci-base";
  for (const b of data.base_ci || []) {
    const where = b.repo + " " + b.branch;
    if (b.state !== "red") {
      const line = el("p", "note ci-base__line ci-base--green", "● CI is green on " + where);
      line.dataset.state = "green";
      host.append(line);
      continue;
    }
    const line = el("p", "note ci-base__line ci-base--red", "● CI is red on " + where);
    line.dataset.state = "red";
    const first = commitId(b.first_red_sha || b.head_sha);
    if (first) line.append(" since ", first);
    if (b.run_url) line.append(" · ", anchor("failed run", b.run_url, "ci-base__run"));
    host.append(line);
  }
  return host;
}
