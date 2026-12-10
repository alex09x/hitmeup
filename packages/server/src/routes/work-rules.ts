/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The rules of a project, for every member to read and for a person who owns
// or administers the project to save:
// - `GET /v1/projects/{p}/rules`: the current rules, or revision 0 with no
//   text and no keys when none were saved;
// - `PUT …/rules` `{base, text, keys}`: a new revision (`work.stale` when
//   `base` is not the current revision; the same text and keys again change
//   nothing), the same answer as `GET` after it;
// - `GET …/rules/revisions`: `{current, revisions}`, newest first, each with
//   its author and time.
// The bodies are the schemas of `@hitmeup/proto` (rules.ts), so a limit
// breaks with the text written there. The server stores only the entry keys.

import { ApiError, SaveRulesRequest } from "@hitmeup/proto";
import { rulesCurrent, rulesRevisions, rulesSave } from "@hitmeup/store/src/project/rules.ts";
import type { Context } from "hono";
import { jsonBody } from "../body.ts";
import { notify } from "../hub.ts";
import { isAdmin } from "../projects.ts";
import type { AppState } from "../state.ts";
import { inProjectAs } from "./reading.ts";

/** What a project without rules reads as. */
const NONE = { revision: 0, text: "", keys: [], author: null, at: null };

/** `GET /v1/projects/{p}/rules`. */
export async function get(c: Context, st: AppState): Promise<Response> {
  return c.json(rulesCurrent(inProjectAs(c, st).db) ?? NONE);
}

/** `PUT /v1/projects/{p}/rules`. */
export async function save(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, SaveRulesRequest);
  const forbidden = () =>
    ApiError.scopeForbidden().withHint(
      "Only a person who owns or administers the project saves its rules.",
    );
  let ip: ReturnType<typeof inProjectAs>;
  try {
    ip = inProjectAs(c, st);
  } catch (e) {
    // An outsider who tries to save is refused, not told the project is missing.
    if (e instanceof ApiError && e.code === "address.not_found") throw forbidden();
    throw e;
  }
  if (ip.me.kind !== "human" || !isAdmin(ip.me)) throw forbidden();
  const before = rulesCurrent(ip.db)?.revision ?? 0;
  const saved = rulesSave(ip.db, { text: req.text, keys: req.keys }, ip.me.name, req.base);
  // A save that changed nothing needs no refresh of anyone's board.
  if (saved.revision !== before) notify(st.hub, ip.project.id);
  return c.json(saved);
}

/** `GET /v1/projects/{p}/rules/revisions`. */
export async function revisions(c: Context, st: AppState): Promise<Response> {
  const ip = inProjectAs(c, st);
  return c.json({ current: rulesCurrent(ip.db), revisions: rulesRevisions(ip.db) });
}
