/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The desks' numbers between the page and the network process. The page
// numbers its desks itself, from 1 again after a reload; the shell gives each
// desk the page starts a number of its own that never comes again for this
// network process, and turns the numbers on the lines both ways. An answer
// for a desk the page no longer runs (stopped, started anew, or of a page
// that was replaced) is dropped, whatever it says: a late board link of an
// earlier sign-in never opens. A replaced page's desks are stopped.

type DeskLine = { k?: unknown; desk?: unknown };

const parse = (line: string): DeskLine | undefined => {
  try {
    const m = JSON.parse(line) as unknown;
    return typeof m === "object" && m !== null ? (m as DeskLine) : undefined;
  } catch {
    return undefined;
  }
};

/** Whether `line` (to the network process) stops a desk. */
export const isDeskStop = (line: string) => parse(line)?.k === "desk_stop";

export class DeskIds {
  private last = 0;
  /** The page's desk numbers to the network process's, and back, for the desks it runs. */
  private readonly toNetId = new Map<number, number>();
  private readonly toPageId = new Map<number, number>();

  /** The page's `line` as the network process gets it: none, one, or more lines. */
  toNet(line: string): string[] {
    const m = parse(line);
    const ofDesk = m?.k === "desk_start" || m?.k === "desk_stop" || m?.k === "desk";
    if (m === undefined || !ofDesk) return [line];
    // A desk's line without a desk number the shell can keep: never sent (a desk the shell does not
    // know of could not be stopped with its page).
    if (typeof m.desk !== "number" || !Number.isSafeInteger(m.desk)) return [];
    const page = m.desk;
    if (m.k === "desk_start") {
      // The page started a number it runs already: the earlier desk is stopped first.
      const out = this.stop(page);
      this.last += 1;
      this.toNetId.set(page, this.last);
      this.toPageId.set(this.last, page);
      out.push(JSON.stringify({ ...m, desk: this.last }));
      return out;
    }
    if (m.k === "desk_stop") return this.stop(page);
    const id = this.toNetId.get(page);
    // A command of a desk not running: nothing to send it to.
    return id === undefined ? [] : [JSON.stringify({ ...m, desk: id })];
  }

  /** The network process's `line` as the page gets it, or nothing for a desk the page does not run. */
  toPage(line: string): string | undefined {
    const m = parse(line);
    if (m === undefined || m.k !== "desk") return line;
    // A desk's line names its desk: one that names none is of no desk the page runs.
    const page = typeof m.desk === "number" ? this.toPageId.get(m.desk) : undefined;
    return page === undefined ? undefined : JSON.stringify({ ...m, desk: page });
  }

  /** The page was replaced (a reload, a renderer gone): its desks are stopped. */
  reset(): string[] {
    const out = [...this.toPageId.keys()].map((id) => JSON.stringify({ k: "desk_stop", desk: id }));
    this.toNetId.clear();
    this.toPageId.clear();
    return out;
  }

  private stop(page: number): string[] {
    const id = this.toNetId.get(page);
    if (id === undefined) return [];
    this.toNetId.delete(page);
    this.toPageId.delete(id);
    return [JSON.stringify({ k: "desk_stop", desk: id })];
  }
}
