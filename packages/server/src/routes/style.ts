/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `GET` and `PUT /v1/projects/{p}/style` (hitmeup-server routes/style.rs):
// the style rule for agent messages. Project owners and admins set it; the
// values, the caller's current right and the change are one transaction.

import { ApiError } from "@hitmeup/proto";
import { isKind } from "@hitmeup/store";
import { roleNow } from "@hitmeup/store/src/project/retention.ts";
import {
  type StyleChange,
  type StyleSettings,
  styleSettings,
  updateStyle,
} from "@hitmeup/store/src/project/style.ts";
import type { Context } from "hono";
import { z } from "zod";
import { jsonBody } from "../body.ts";
import { invalid } from "../errors.ts";
import { effective } from "../messaging/style.ts";
import type { AppState } from "../state.ts";
import { inProjectAs } from "./reading.ts";

/** Absent and null are the same: left as it is. */
const opt = <T extends z.ZodType>(t: T) => t.nullish().transform((v) => v ?? null);

const SetReq = z.object({
  /** `warn`, `ste-strict` or `off`. */
  mode: opt(z.string()),
  /** The longest sentence, in words (5–100). */
  max_words: opt(z.number().int()),
  /** The project's language (a tag like `en`); `""` clears it. */
  locale: opt(z.string()),
});

function shown(s: StyleSettings) {
  const [mode, max, locale] = effective(s);
  return { mode, max_words: max, locale };
}

/** `GET /v1/projects/{p}/style`. */
export const get = (c: Context, st: AppState): Response =>
  c.json(shown(styleSettings(inProjectAs(c, st).db)));

/** A language tag: empty, or alphanumeric parts joined by `-`, at most 35 bytes. */
const tagOk = (t: string) =>
  t === "" || (t.length <= 35 && t.split("-").every((p) => /^[A-Za-z0-9]+$/.test(p)));

/** `PUT /v1/projects/{p}/style` (project owners and admins). */
export async function set(c: Context, st: AppState): Promise<Response> {
  const req = await jsonBody(c, SetReq);
  const { mode, max_words: max, locale } = req;
  if (mode !== null && !["warn", "ste-strict", "off"].includes(mode)) {
    throw invalid("`mode` is warn, ste-strict or off.");
  }
  if (max !== null && (max < 5 || max > 100)) throw invalid("`max_words` is 5 to 100.");
  if (locale !== null && !tagOk(locale))
    throw invalid("`locale` is a language tag like en or en-GB.");
  const change: StyleChange = {};
  if (mode !== null) change.mode = mode;
  if (max !== null) change.max_words = String(max);
  if (locale !== null) change.locale = locale;
  const ip = inProjectAs(c, st);
  try {
    const now = updateStyle(ip.db, change, (tx) => {
      const r = roleNow(tx, ip.me.id);
      return r !== null && r.kind === "human" && (r.role === "owner" || r.role === "admin");
    });
    return c.json(shown(now));
  } catch (e) {
    if (isKind(e, "forbidden")) {
      throw ApiError.scopeForbidden().withHint("Project owners and admins set the style rule.");
    }
    throw e;
  }
}
