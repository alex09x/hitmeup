/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The one-line safe preview of a message, the same wherever it is made
// (crates/hitmeup-proto/src/preview.rs).

/** Max characters of a preview. */
export const PREVIEW_CHARS = 120;

/** Control characters, zero-width marks, line separators and bidi controls. */
const UNSAFE = /[\p{Cc}\u{200b}-\u{200f}\u{2028}-\u{202e}\u{2066}-\u{2069}]/gu;

/** The whole text as one safe line: unsafe characters as spaces, runs collapsed. */
export function oneLine(body: string): string {
  return body.replace(UNSAFE, " ").split(/\s+/u).filter(Boolean).join(" ");
}

/**
 * A one-line, terminal-safe preview, cut to PREVIEW_CHARS with `…`, between
 * words when a space falls in the last third; never `end.…`.
 */
export function preview(body: string): string {
  const line = [...oneLine(body)];
  if (line.length <= PREVIEW_CHARS) return line.join("");
  let head = line.slice(0, PREVIEW_CHARS - 1);
  // A head the text breaks right after already ends with a whole word.
  const whole = line[PREVIEW_CHARS - 1] === " ";
  const space = head.lastIndexOf(" ");
  if (!whole && space >= 0 && space >= Math.floor((PREVIEW_CHARS * 2) / 3)) {
    head = head.slice(0, space);
  }
  return `${head.join("").replace(/[\s.,;:]+$/u, "")}…`;
}
