/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The network process starts with the window and says its first word (the
// saved sign-in) at once, often before the page has loaded and listens. A
// line sent to a page not listening yet is lost, and without that first word
// the window never leaves its start screen. So the shell holds the lines until
// the page says it listens, then gives them in order.

export class LineGate {
  /** The lines held, oldest first, until the page listens. */
  private held: string[] | undefined = [];

  constructor(private readonly deliver: (line: string) => void) {}

  /** A line from the network process: given now if the page listens, else held. */
  line(line: string): void {
    if (this.held === undefined) this.deliver(line);
    else this.held.push(line);
  }

  /** The page listens: every held line, in order, then each as it comes. */
  open(): void {
    const held = this.held ?? [];
    this.held = undefined;
    for (const l of held) this.deliver(l);
  }
}
