/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Display labels that the owner of a machine reports for an agent
// (crates/hitmeup-proto/src/provider.rs).

import { z } from "zod";

// Built from text, so that a formatter never turns the escapes into the
// invisible characters themselves (a raw U+2028 would end the line).
const INVISIBLE = new RegExp(
  "[\\u00ad\\u034f\\u061c\\u115f\\u1160\\u17b4\\u17b5\\u180b-\\u180f\\u200b-\\u200f" +
    "\\u202a-\\u202e\\u2060-\\u206f\\u3164\\ufe00-\\ufe0f\\ufeff\\uffa0\\ufff0-\\ufff8" +
    "\\u{1bca0}-\\u{1bca3}\\u{1d173}-\\u{1d17a}\\u{e0000}-\\u{e0fff}]",
  "u",
);
const BIDI_OR_BREAK = /[\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u;
const SPACE_CONTROL_MARK = /[\s\p{Cc}\p{M}]/u;
const CONTROL = /\p{Cc}/u;

/** A character that shows on its own: not space, control, a combining mark or invisible. */
function visibleBase(c: string): boolean {
  return !SPACE_CONTROL_MARK.test(c) && !INVISIBLE.test(c);
}

/** 1 to 80 visible characters on one line, with no space at either end. */
export function providerLabel(value: string): boolean {
  const chars = [...value];
  return (
    chars.length > 0 &&
    chars.length <= 80 &&
    value.trim() === value &&
    chars.some(visibleBase) &&
    !CONTROL.test(value) &&
    !BIDI_OR_BREAK.test(value)
  );
}

export const PROVIDER_ERROR = "Each provider label needs 1 to 80 visible characters on one line.";

export const Provider = z
  .strictObject({ tool: z.string(), model: z.string() })
  .refine((p) => providerLabel(p.tool) && providerLabel(p.model), { error: PROVIDER_ERROR });
export type Provider = z.infer<typeof Provider>;
