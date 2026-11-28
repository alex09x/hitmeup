/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The title and the text of a new Request, from what was sent
// (hitmeup-server work/split.rs). A `title` of at most TITLE_MAX characters
// on one line is kept as it is, with its `text`. Any other is split: its
// first line, cut at a word to fit with `…`, is the title; the whole of it
// is the text, and a `text` sent with it follows after an empty line. The
// text is never cut: one longer than TEXT_MAX is refused.

import { TEXT_MAX, TITLE_MAX } from "@hitmeup/proto";
import { invalid } from "../errors.ts";
import { bounded } from "./core.ts";

/** A whitespace character, as Rust's `char::is_whitespace`. */
const space = (c: string) => /\s/u.test(c);

/**
 * `line` as a title of at most `max` characters: as it is when it fits;
 * otherwise cut at the last space that leaves room for `…` (or at a
 * character, when there is no such space), with `…` after it.
 */
export function headline(line: string, max: number): string {
  const chars = [...line];
  if (chars.length <= max) return line;
  const room = Math.max(0, max - 1);
  // The cut is at a word when the next character is a space.
  let at = room;
  if (!space(chars[room] ?? "")) {
    const before = chars.slice(0, room);
    let last = -1;
    for (let i = before.length - 1; i >= 0; i--) {
      if (space(before[i] ?? "")) {
        last = i;
        break;
      }
    }
    at = last >= 0 ? last : room;
  }
  const head = chars.slice(0, at).join("").trimEnd();
  return `${head === "" ? chars.slice(0, room).join("") : head}…`;
}

/** The title and the text of a new Request from the `title` and `text` sent; `request.invalid` when out of bounds. */
export function splitRequest(title: string, text: string): [string, string] {
  const whole = title.trim();
  if (whole === "") throw invalid("`title` is empty.");
  const breaks = /[\n\r]/.test(whole);
  if (!breaks && [...whole].length <= TITLE_MAX)
    return [whole, bounded(text, TEXT_MAX, "text", true)];
  const first = (whole.split(/[\n\r]/)[0] ?? whole).trimEnd();
  const extra = text.trim();
  const body = extra === "" ? whole : `${whole}\n\n${extra}`;
  if ([...body].length > TEXT_MAX) {
    throw invalid(`\`title\` and \`text\` together are longer than ${TEXT_MAX} characters.`);
  }
  return [headline(first, TITLE_MAX), body];
}
