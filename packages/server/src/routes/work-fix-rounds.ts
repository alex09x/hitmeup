/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `GET` and `PUT /v1/projects/{p}/fix-rounds` `{max_fix_rounds}`: how many
// fix rounds a Ticket gets before a person decides
// (hitmeup-server routes/work_fix_rounds.rs). The store checks who sets it.
// It is the work setting `review_failures_before_escalation` less one: `GET`
// reads its effective value, `PUT` writes the project's override, and
// `default` is what the project has without one (the global default).

import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import {
  MAX_FIX_ROUNDS,
  workDefaultFixRounds,
  workMaxFixRounds,
  workSetMaxFixRounds,
} from "@hitmeup/store/src/project/work-fix-rounds.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import type { AppState } from "../state.ts";
import { inProjectAs } from "./reading.ts";

const shown = (db: ProjectDb) => ({
  max_fix_rounds: workMaxFixRounds(db),
  default: workDefaultFixRounds(db),
  max: MAX_FIX_ROUNDS,
});

/** `GET /v1/projects/{p}/fix-rounds`. */
export async function get(c: Context, st: AppState): Promise<Response> {
  return c.json(shown(inProjectAs(c, st).db));
}

/** `PUT /v1/projects/{p}/fix-rounds`. */
export async function set(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, z.strictObject({ max_fix_rounds: z.number().int() }));
  const ip = inProjectAs(c, st);
  workSetMaxFixRounds(ip.db, req.max_fix_rounds, ip.me.id);
  return c.json(shown(ip.db));
}
