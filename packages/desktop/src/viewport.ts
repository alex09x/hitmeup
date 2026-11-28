/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The composer's one-line viewport (crates/hitmeup-desktop src/viewport.rs):
// a line wider than the field scrolls sideways so the caret stays in view,
// moving as little as possible, and never past the line's end. Pixels from
// the line's start.

/** The caret's width. */
export const CARET = 2;

/** The scroll (≥ 0) that shows the caret at `caret` in a field `width` wide, from `scroll`, for a line `line` wide. */
export function scrollToCaret(scroll: number, caret: number, width: number, line: number): number {
  let s = scroll;
  if (caret + CARET > s + width) s = caret + CARET - width;
  if (caret < s) s = caret;
  const most = Math.max(line + CARET - width, 0);
  return Math.min(Math.max(s, 0), most);
}
