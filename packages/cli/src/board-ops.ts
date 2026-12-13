/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board operations as functions of a client and a project: each returns
// the server's JSON and prints nothing. The CLI (work-cmd.ts) formats the
// result; the MCP tools return it as it is. The client is the agent (or the
// person) the call is made as, so the same rights and refusals apply.

import { work as api, type Client } from "@hitmeup/client";
import { work } from "@hitmeup/proto";
import { call, fail } from "./failure.ts";
import { at, type Json } from "./json.ts";

const usage = (why: string) => fail("client.usage", why);

/** `site#2` as its Request's code and its number. */
export function named(name: string): [string, number] {
  const t = work.parseTicketName(name);
  if (!t) throw usage(`\`${name}\` is no Ticket name; write it like site#2`);
  return [t.code, t.n];
}

/** An accept is given for a revision that was read: `showCmd` is the command that prints it. */
export function readFirst(ifRev: number | undefined, showCmd: string): void {
  if (ifRev === undefined) {
    throw usage(
      `say which revision you accept: --if-rev N (\`${showCmd}\` prints it as \`rev N\`)`,
    );
  }
}

/** The revision a change is decided on: the one given, or the item's now. */
export const rev = (given: number | undefined, now: Json) =>
  given ?? (typeof at(now, "rev") === "number" ? (at(now, "rev") as number) : 0);

/** Move Ticket `name` to `to`. */
export async function ticketGo(
  c: Client,
  p: string,
  name: string,
  to: string,
  ifRev?: number,
  note?: string,
): Promise<Json> {
  const [code, n] = named(name);
  const now = ifRev === undefined ? await call(api.ticketGet(c, p, code, n)) : null;
  const m: api.Move = { to, ifRev: rev(ifRev, now) };
  if (note !== undefined) m.note = note;
  return call(api.ticketMove(c, p, code, n, m));
}

export interface RequestNewArgs {
  chat: string;
  title: string;
  code?: string;
  text?: string;
  key?: string;
}

export function requestNew(c: Client, p: string, a: RequestNewArgs): Promise<Json> {
  const body = { chat: a.chat, title: a.title, code: a.code ?? null, text: a.text ?? "" };
  // A long title is split by the server: its first line, cut to fit, is the title.
  return call(api.requestNew(c, p, body, a.key));
}

export const requestList = (c: Client, p: string, state?: string): Promise<Json> =>
  call(api.requestList(c, p, state));

export const requestGet = (c: Client, p: string, code: string): Promise<Json> =>
  call(api.requestGet(c, p, code));

/** Write the spec of Request `code`; a shaped one needs the revision read. */
export async function requestSpec(
  c: Client,
  p: string,
  code: string,
  spec: string | undefined,
  ifRev?: number,
): Promise<Json> {
  if (spec === undefined) throw usage("give the spec: --file SPEC.md, or its words");
  const now = ifRev === undefined ? await call(api.requestGet(c, p, code)) : null;
  if ((at(now, "shape") ?? null) !== null) readFirst(ifRev, `hmu -p ${p} request show ${code}`);
  return call(api.requestSpec(c, p, code, spec, rev(ifRev, now)));
}

export async function requestMove(
  c: Client,
  p: string,
  code: string,
  to: string,
  note?: string,
  ifRev?: number,
): Promise<Json> {
  if (to === "building") readFirst(ifRev, `hmu -p ${p} request show ${code}`);
  const now = ifRev === undefined ? await call(api.requestGet(c, p, code)) : null;
  const m: api.Move = { to, ifRev: rev(ifRev, now) };
  if (note !== undefined) m.note = note;
  return call(api.requestMove(c, p, code, m));
}

export const requestApprove = (
  c: Client,
  p: string,
  code: string,
  ifRev?: number,
  note?: string,
): Promise<Json> => call(api.requestApprove(c, p, code, ifRev, note));

export const requestReject = (
  c: Client,
  p: string,
  code: string,
  ifRev?: number,
  note?: string,
): Promise<Json> => call(api.requestReject(c, p, code, ifRev, note));

export interface AnswerArgs {
  round: number;
  ifRev: number;
  choices?: string;
  recommended?: boolean;
}

export function requestAnswer(c: Client, p: string, code: string, a: AnswerArgs): Promise<Json> {
  const answer = {
    round: a.round,
    if_rev: a.ifRev,
    choices: a.choices ?? null,
    recommended: a.recommended === true,
  };
  return call(api.requestAnswer(c, p, code, answer));
}

export const requestReturn = (
  c: Client,
  p: string,
  code: string,
  ifRev: number,
  note: string,
): Promise<Json> => call(api.requestReturn(c, p, code, ifRev, note));

export interface TicketNewArgs {
  title: string;
  text?: string;
  criteria?: string[];
  profile?: string;
  blockedBy?: string[];
  key?: string;
}

export function ticketNew(c: Client, p: string, code: string, a: TicketNewArgs): Promise<Json> {
  const body = {
    title: a.title,
    text: a.text ?? "",
    criteria: a.criteria ?? [],
    profile: a.profile ?? null,
    blocked_by: a.blockedBy ?? [],
  };
  return call(api.ticketNew(c, p, code, body, a.key));
}

export const board = (c: Client, p: string): Promise<Json> => call(api.board(c, p));

/** The board as the server gives it, unchanged: one read. Narrowing by Request is the formatter's job. */
export const ticketList = (c: Client, p: string): Promise<Json> => call(api.board(c, p));

export const waiting = (c: Client, p: string): Promise<Json> => call(api.waiting(c, p));

export function ticketGet(c: Client, p: string, name: string): Promise<Json> {
  const [code, n] = named(name);
  return call(api.ticketGet(c, p, code, n));
}

export interface TicketEditArgs {
  title?: string;
  /** The text, or a function that gives it; it runs after the checks and the revision lookup. */
  text?: string | (() => string | undefined);
  criteria?: string[];
  profile?: string;
  blockedBy?: string[];
  /** false clears the blockers (--no-blocks). */
  blocks?: boolean;
  ifRev?: number;
}

export async function ticketEdit(
  c: Client,
  p: string,
  name: string,
  o: TicketEditArgs,
): Promise<Json> {
  const [code, n] = named(name);
  if (o.blocks === false && (o.blockedBy ?? []).length > 0)
    throw usage("--blocked-by and --no-blocks exclude each other");
  const now = o.ifRev === undefined ? await call(api.ticketGet(c, p, code, n)) : null;
  // --no-blocks clears them; --blocked-by sets them; neither keeps them.
  let blocks = (o.blockedBy ?? []).length > 0 ? o.blockedBy : null;
  if (o.blocks === false) blocks = [];
  const criteria = (o.criteria ?? []).length > 0 ? o.criteria : null;
  const body = {
    if_rev: rev(o.ifRev, now),
    title: o.title ?? null,
    text: (typeof o.text === "function" ? o.text() : o.text) ?? null,
    criteria,
    profile: o.profile ?? null,
    blocked_by: blocks,
  };
  return call(api.ticketEdit(c, p, code, n, body));
}

/** A move to the queue retries the landing and needs the revision read. */
export function moveCheck(to: string, ifRev: number | undefined): void {
  if (to === "queue" && ifRev === undefined)
    throw usage("Read the Ticket and pass --if-rev N to retry its landing.");
}

export function ticketMove(
  c: Client,
  p: string,
  name: string,
  to: string,
  note?: string,
  ifRev?: number,
): Promise<Json> {
  moveCheck(to, ifRev);
  return ticketGo(c, p, name, to, ifRev, note);
}

export const ticketTake = (c: Client, p: string, name: string): Promise<Json> =>
  ticketGo(c, p, name, "running");

export function ticketAccept(
  c: Client,
  p: string,
  name: string,
  note?: string,
  ifRev?: number,
): Promise<Json> {
  readFirst(ifRev, `hmu -p ${p} ticket show ${name}`);
  return ticketGo(c, p, name, "accepted", ifRev, note);
}

/** Put the accepted Ticket `name`, which waits for the lead because of its group, back in the Queue. */
export async function ticketRequeue(
  c: Client,
  p: string,
  name: string,
  ifRev?: number,
): Promise<Json> {
  const [code, n] = named(name);
  const now = ifRev === undefined ? await call(api.ticketGet(c, p, code, n)) : null;
  return call(api.ticketRequeue(c, p, code, n, rev(ifRev, now)));
}

/** Schedule a fresh review of the current candidate of Ticket `name`, without a rebuild. */
export async function ticketReviewAgain(
  c: Client,
  p: string,
  name: string,
  ifRev?: number,
): Promise<Json> {
  const [code, n] = named(name);
  const now = ifRev === undefined ? await call(api.ticketGet(c, p, code, n)) : null;
  return call(api.ticketReviewAgain(c, p, code, n, rev(ifRev, now)));
}

export function ticketReturn(
  c: Client,
  p: string,
  name: string,
  note: string,
  ifRev?: number,
): Promise<Json> {
  if (ifRev === undefined) {
    throw usage(
      `Say which revision you want to return: --if-rev N (hmu -p ${p} ticket show ${name} prints it as rev N).`,
    );
  }
  return ticketGo(c, p, name, "ready", ifRev, note);
}
