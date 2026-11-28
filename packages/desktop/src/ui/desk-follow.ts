/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The transcript follows its newest message (crates/hitmeup-desktop
// src/desk_follow.rs): a chat opened shows its end; a new message scrolls to
// it when the person was at the end already, or wrote it; someone reading
// older messages is left where they are. The transcript element is drawn
// anew; its scroll is kept here across draws.

import type { MessageRow } from "@hitmeup/desktop-core/src/present.ts";
import type { ChatKey } from "@hitmeup/desktop-core/src/view.ts";

/** How close to the end still counts as at the end (px). */
const NEAR = 48;

export class Follow {
  /** Where the transcript was scrolled, and its sizes, as last laid out. */
  top = 0;
  height = 0;
  view = 0;
  /** Scroll to the end on the next draw. */
  toEnd = false;
  /** The chat and its newest message when last drawn. */
  private seen: [string | undefined, string | undefined] = [undefined, undefined];

  /** Whether the transcript is at (or near) its end, as last laid out. */
  atEnd(): boolean {
    const max = this.height - this.view;
    return max <= NEAR || this.top >= max - NEAR;
  }

  /** Before chat `key`'s transcript is drawn from `rows`: to its end if the chat is new to it, a new message came at the end, or it is the person's own. */
  before(key: ChatKey, rows: readonly MessageRow[], me: string): void {
    const last = rows.at(-1);
    const now: [string, string | undefined] = [`${key[0]}\n${key[1]}`, last?.id];
    const was = this.seen;
    this.seen = now;
    if (was[0] === now[0] && was[1] === now[1]) return;
    if (was[0] !== now[0] || last?.sender === me || this.atEnd()) this.toEnd = true;
  }

  /** Another pane is shown: a chat shown next opens at its end. */
  left(): void {
    this.seen = [undefined, undefined];
  }

  /** The transcript element `el` was drawn: put its scroll back, or at its end; and keep following it. */
  drawn(el: HTMLElement): void {
    if (this.toEnd) {
      this.toEnd = false;
      this.top = Math.max(el.scrollHeight - el.clientHeight, 0);
    }
    el.scrollTop = this.top;
    this.height = el.scrollHeight;
    this.view = el.clientHeight;
    el.addEventListener("scroll", () => {
      this.top = el.scrollTop;
      this.height = el.scrollHeight;
      this.view = el.clientHeight;
    });
  }
}
