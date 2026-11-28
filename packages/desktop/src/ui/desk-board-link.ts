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
// link with this app's sign-in; the shell opens it (src/shell/board.ts) and
// the page learns only whether it opened.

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

/**
 * The board opened, or why it did not. The shell opens the link itself, from
 * the network process's answer (src/shell/board-url.ts takeBoard): the page
 * never holds it.
 */
export function onBoard(d: Desk, r: Res<null>): void {
  d.boardNote = r.ok ? undefined : `The board did not open: ${r.why}`;
}
