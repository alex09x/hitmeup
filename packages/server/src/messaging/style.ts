/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The project's style rule for agent messages (hitmeup-server
// messaging/style.rs):
// - `style.mode`: `warn` (default: the message goes through, the agent gets
//   `style.sentence_too_long` warnings with exact spans), `ste-strict`, `off`;
// - `style.max_words`: the one threshold (default 25);
// - `style.locale`: the project's declared language. Strict mode REFUSES only
//   a message whose declared language is English; anything else gets warnings.
// People are never checked.

import { ApiError, DEFAULT_MAX_WORDS, longSentences } from "@hitmeup/proto";
import type { ProjectDb } from "@hitmeup/store/src/project/index.ts";
import { type StyleSettings, styleSettings } from "@hitmeup/store/src/project/style.ts";
import type { InProject } from "../projects.ts";

/** Stored settings with the defaults applied: mode, max words, declared locale. */
export function effective(s: StyleSettings): [string, number, string | null] {
  const n =
    s.max_words !== null && /^\d+$/.test(s.max_words) ? Number(s.max_words) : DEFAULT_MAX_WORDS;
  return [s.mode ?? "warn", n, s.locale];
}

export const settings = (db: ProjectDb) => effective(styleSettings(db));

/** Whether a language tag is English (`en`, `en-GB`, …). */
export const english = (tag: string) => (tag.split(/[-_]/)[0] ?? "").toLowerCase() === "en";

/** Check `body` sent (or edited) by the caller, declared as `lang`: the warnings, or the refusal in strict mode. */
export function checkStyle(
  ip: InProject,
  body: string,
  lang: string | null,
): Record<string, unknown>[] {
  if (ip.me.kind === "human") return [];
  const [mode, max, locale] = settings(ip.db);
  if (mode === "off") return [];
  const long = longSentences(body, max);
  const first = long[0];
  if (first === undefined) return [];
  const declared = lang ?? locale;
  if (mode === "ste-strict" && declared !== null && english(declared)) {
    throw new ApiError(
      "style.sentence_too_long",
      `A sentence has ${first.words} words (bytes ${first.start}-${first.end}); this project allows ${max}.`,
    ).withHint(
      "Split it into shorter sentences, one idea each; quoted text (> …) and code are not checked.",
    );
  }
  return long.map((s) => ({
    code: "style.sentence_too_long",
    message: `A sentence has ${s.words} words; the project's limit is ${max}.`,
    span: { start: s.start, end: s.end },
    words: s.words,
    max_words: max,
  }));
}
