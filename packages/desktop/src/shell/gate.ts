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
// the page says it listens, then gives them in order. A reloaded page is a new
// one: the gate holds again, and the shell asks for the first word anew.

const isStop = (line: string) => {
  try {
    return (JSON.parse(line) as { k?: unknown })?.k === "stopped";
  } catch {
    return false;
  }
};

export class LineGate {
  /** The lines held, oldest first, until the page listens. */
  private held: string[] | undefined = [];
  /** The network process's stop, once said: every later page is told it too. */
  private stop: string | undefined;

  constructor(private readonly deliver: (line: string) => void) {}

  /** A line from the network process: given now if the page listens, else held. */
  line(line: string): void {
    if (isStop(line)) this.stop = line;
    if (this.held === undefined) this.deliver(line);
    else this.held.push(line);
  }

  /**
   * A new page took the window (a reload): it does not listen yet, so lines
   * are held again. Whether the new page needs the network process's first
   * word asked anew: when the earlier page had listened, and the process has
   * not stopped (then the new page is told the stop instead).
   */
  close(): boolean {
    if (this.held !== undefined) return false;
    this.held = this.stop === undefined ? [] : [this.stop];
    return this.stop === undefined;
  }

  /** The page listens: every held line, in order, then each as it comes. */
  open(): void {
    const held = this.held ?? [];
    this.held = undefined;
    for (const l of held) this.deliver(l);
  }
}
