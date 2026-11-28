/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The sidebar's Board: the project's web board (Requests, Tickets, the Team)
// in a window of the app. The network side asks the server for a one-time
// link with this app's sign-in; the shell opens it (src/shell/board.ts).

import type { Res } from "../protocol.ts";
import type { Desk } from "./desk.ts";

/** The web board's path of project `name`. */
export const boardPath = (name: string) => `/app/p/${encodeURIComponent(name)}`;

/** Open the current project's board. */
export function askBoard(d: Desk): void {
  const p = d.project();
  if (p === undefined) return;
  d.boardNote = d.ask({ c: "board", next: boardPath(p[1]) })
    ? "Opening the board…"
    : "The network side stopped; restart hitmeup to try again.";
  d.notify();
}

/** The link came, or why it did not. */
export function onBoard(d: Desk, r: Res<string>): void {
  if (r.ok) {
    d.boardNote = undefined;
    d.shell.openBoard?.(r.value);
  } else d.boardNote = `The board did not open: ${r.why}`;
}
