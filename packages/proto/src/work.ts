/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Work on the board (crates/hitmeup-proto/src/work.rs): a Request (what
// someone wants) and its Tickets (the slices of it), their states, and who
// may move them where. The table is the same for the server, the CLI and
// the app; the server is the one that decides. A state changes only through
// an operation checked against this table; text in a thread never moves
// anything. Exported as the `work` namespace.

import { createHash } from "node:crypto";
import { z } from "zod";

/** The states of a Request, in board order. */
export const RequestState = z.enum(["inbox", "shaping", "building", "done", "cancelled"]);
/** The states of a Ticket, in board order. */
export const TicketState = z.enum([
  "backlog",
  "ready",
  "running",
  "review",
  "accepted",
  "queue",
  "done",
  "cancelled",
  "superseded",
]);
export type RequestState = z.infer<typeof RequestState>;
export type TicketState = z.infer<typeof TicketState>;

/**
 * Who asks for a move: a person of the project, an agent with the
 * coordinator role, any other agent or service, the server itself on facts
 * it checked, the one writer of the base branch (the Queue), or the lead (a
 * lead Run's decision, applied by the store).
 */
export type Mover = "person" | "coordinator" | "agent" | "machine" | "queue" | "lead";

/** Whether work on a Request can still go on. */
export const requestOpen = (s: RequestState) => s !== "done" && s !== "cancelled";
/** Whether work on a Ticket can still go on. */
export const ticketOpen = (s: TicketState) =>
  s !== "done" && s !== "cancelled" && s !== "superseded";

const REQUEST_MOVES: Record<string, readonly Mover[] | undefined> = {
  "inbox>shaping": ["person", "coordinator"],
  "shaping>building": ["person", "machine"],
  "building>done": ["person", "machine"],
  // Replan: the Request goes back to Shaping (the lead's `replan`, or a person).
  "building>shaping": ["person", "lead"],
};

/** Why `by` may not move a Request from `from` to `to`; undefined if it may. */
export function requestMove(from: RequestState, to: RequestState, by: Mover): string | undefined {
  if (!requestOpen(from)) return `The Request is ${from}: it does not move any more.`;
  const who = to === "cancelled" ? ["person"] : REQUEST_MOVES[`${from}>${to}`];
  if (who === undefined) return `A Request does not go from ${from} to ${to}.`;
  if (who.includes(by)) return undefined;
  return to === "building"
    ? "Only a person accepts a spec."
    : `Only a person moves a Request to ${to}.`;
}

const TICKET_MOVES: Record<string, readonly Mover[] | undefined> = {
  "backlog>ready": ["person", "coordinator", "machine"],
  "ready>backlog": ["person"],
  // Start again a Ticket that waits after its Runs failed in a row.
  "ready>ready": ["person"],
  "ready>running": ["person", "machine"],
  // A person sends the candidate of a Ready Ticket back to Review (the store checks the candidate).
  "ready>review": ["person"],
  "running>review": ["person", "machine"],
  "running>ready": ["person", "machine"],
  "review>ready": ["person", "machine"],
  "review>accepted": ["person", "machine"],
  "accepted>review": ["person", "machine"],
  "accepted>queue": ["machine"],
  "queue>accepted": ["person"],
  "queue>queue": ["person"],
  "queue>done": ["queue"],
  "queue>ready": ["queue"],
};

/** Why `by` may not move a Ticket from `from` to `to`; undefined if it may. */
export function ticketMove(from: TicketState, to: TicketState, by: Mover): string | undefined {
  if (!ticketOpen(from)) return `The Ticket is ${from}: it does not move any more.`;
  // Done is said only by the Queue, on what the remote base holds.
  if (to === "done" && by !== "queue") {
    return "Done means the code is in the base branch: only the Queue says it, after it read the base.";
  }
  const listed = TICKET_MOVES[`${from}>${to}`];
  const who = listed ?? (to === "cancelled" || to === "superseded" ? ["person"] : undefined);
  if (who === undefined) return `A Ticket does not go from ${from} to ${to}.`;
  return who.includes(by)
    ? undefined
    : `This move (${from} to ${to}) is not open to the one who asks.`;
}

/** Whether `code` can name a Request: 2 to 12 of `a-z0-9`, a letter first. */
export const validCode = (code: string) => /^[a-z][a-z0-9]{1,11}$/.test(code);

/** A code made from `title`: its first word of ASCII letters and digits, cut to 8; `req` if none. */
export function codeFrom(title: string): string {
  const word = (/[A-Za-z][A-Za-z0-9]*/.exec(title)?.[0] ?? "").slice(0, 8).toLowerCase();
  return validCode(word) ? word : "req";
}

/** The name of Ticket `n` of Request `code`: `site#2`. */
export const ticketName = (code: string, n: number) => `${code}#${n}`;

/** `site#2` (or `site-2`, where `#` is not welcome) as its Request's code and number. */
export function parseTicketName(name: string): { code: string; n: number } | undefined {
  const cut = Math.max(name.lastIndexOf("#"), name.lastIndexOf("-"));
  if (cut < 0) return undefined;
  const code = name.slice(0, cut).replace(/[A-Z]/g, (c) => c.toLowerCase());
  const digits = name.slice(cut + 1);
  const n = /^\+?[0-9]+$/.test(digits) ? Number(digits) : Number.NaN;
  return Number.isSafeInteger(n) && n >= 1 && validCode(code) ? { code, n } : undefined;
}

/**
 * The digest of one revision of a check profile: SHA-256 (hex) over its
 * name, revision, repository, time limit and commands. The Runner makes it
 * again before it runs a command, so what runs is what was allowed.
 */
export function profileDigest(
  name: string,
  rev: number,
  repo: string,
  checks: readonly (readonly string[])[],
  timeoutS: number,
): string {
  const content = `${name}\n${rev}\n${repo}\n${timeoutS}\n${JSON.stringify(checks)}`;
  return createHash("sha256").update(content).digest("hex");
}
