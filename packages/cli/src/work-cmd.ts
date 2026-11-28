/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board from the command line (crates/hmu/src/work_cmd.rs and
// work_cmd/requests.rs): `hmu request`, `ticket`, `board`, `waiting`,
// `fix-rounds` and `queue`, as a person or as an agent (--as).
//
// A change is decided on the item as it is read just before, or on the
// revision given with --if-rev: when someone changed it meanwhile the server
// refuses (`work.stale`), and nothing is done twice.

import { readFileSync, statSync } from "node:fs";
import { admin, work as api, messages, segment } from "@hitmeup/client";
import { work } from "@hitmeup/proto";
import type { Env } from "./env.ts";
import { call, fail } from "./failure.ts";
import { printJson } from "./io.ts";
import { at, type Json, maybeStr, shown, str } from "./json.ts";
import { project, type Scope } from "./messages.ts";
import * as fmt from "./work-fmt.ts";

/** The longest text read from a file (the server's own limit is lower). */
const FILE_MAX = 1024 * 1024;

const usage = (why: string) => fail("client.usage", why);
const show = (env: Env, s: Scope, v: Json, text: string) =>
  s.json ? printJson(env, v) : env.out(text);
const stateOf = (v: Json) => fmt.cap(maybeStr(v, "state") ?? "?");

/** The text given as words, or the content of `file`; undefined for neither. */
export function textOf(text: string | undefined, file: string | undefined): string | undefined {
  if (file === undefined) return text;
  try {
    if (statSync(file).size > FILE_MAX) throw usage(`${file} is larger than 1 MiB`);
    return readFileSync(file, "utf8");
  } catch (e) {
    if ((e as Error).name === "Failure") throw e;
    throw fail("client.io", `${file}: ${(e as Error).message}`);
  }
}

/** `site#2` as its Request's code and its number. */
function named(name: string): [string, number] {
  const t = work.parseTicketName(name);
  if (!t) throw usage(`\`${name}\` is no Ticket name; write it like site#2`);
  return [t.code, t.n];
}

/** An accept is given for a revision that was read: `show` is the command that prints it. */
function readFirst(ifRev: number | undefined, showCmd: string): void {
  if (ifRev === undefined) {
    throw usage(
      `say which revision you accept: --if-rev N (\`${showCmd}\` prints it as \`rev N\`)`,
    );
  }
}

/** The revision a change is decided on: the one given, or the item's now. */
const rev = (given: number | undefined, now: Json) =>
  given ?? (typeof at(now, "rev") === "number" ? (at(now, "rev") as number) : 0);

/** Move Ticket `name` to `to`. */
async function go(s: Scope, p: string, name: string, to: string, ifRev?: number, note?: string) {
  const [code, n] = named(name);
  const now = ifRev === undefined ? await call(api.ticketGet(s.client, p, code, n)) : null;
  const m: api.Move = { to, ifRev: rev(ifRev, now) };
  if (note !== undefined) m.note = note;
  return call(api.ticketMove(s.client, p, code, n, m));
}

const moved = (v: Json) => `${maybeStr(v, "name") ?? "?"} is in ${stateOf(v)}\n`;

export interface RequestNew {
  text?: string;
  file?: string;
  code?: string;
  key?: string;
}

export async function requestNew(env: Env, s: Scope, chat: string, title: string[], o: RequestNew) {
  const p = project(s, env);
  const body = {
    chat,
    title: title.join(" "),
    code: o.code ?? null,
    text: textOf(o.text, o.file) ?? "",
  };
  // A long title is split by the server: its first line, cut to fit, is the title.
  const v = await call(api.requestNew(s.client, p, body, o.key));
  // As it is now: a repeat with its key answers with a Request that may have moved.
  const code = maybeStr(v, "code") ?? "?";
  const inbox = str(v, "state") === "inbox";
  let next = "";
  if (inbox) {
    next =
      at(v, "coordinator") === true
        ? ` The Coordinator can take it when an approved Runner polls. By hand: hmu -p ${p} request move ${code} shaping`
        : ` Next: hmu -p ${p} request move ${code} shaping`;
  }
  show(env, s, v, `request ${code} is in ${stateOf(v)} (${maybeStr(v, "chat") ?? "?"}).${next}\n`);
}

export async function requestList(env: Env, s: Scope, state?: string) {
  const v = await call(api.requestList(s.client, project(s, env), state));
  show(env, s, v, fmt.requests(v));
}

export async function requestShow(env: Env, s: Scope, code: string) {
  const v = await call(api.requestGet(s.client, project(s, env), code));
  show(env, s, v, fmt.request(v));
}

export async function requestSpec(
  env: Env,
  s: Scope,
  code: string,
  words: string[],
  file?: string,
  ifRev?: number,
) {
  const p = project(s, env);
  const spec = textOf(words.length === 0 ? undefined : words.join(" "), file);
  if (spec === undefined) throw usage("give the spec: --file SPEC.md, or its words");
  const now = ifRev === undefined ? await call(api.requestGet(s.client, p, code)) : null;
  if ((at(now, "shape") ?? null) !== null) readFirst(ifRev, `hmu -p ${p} request show ${code}`);
  const v = await call(api.requestSpec(s.client, p, code, spec, rev(ifRev, now)));
  const c = maybeStr(v, "code") ?? "?";
  show(
    env,
    s,
    v,
    `${c}: spec revision ${shown(at(v, "spec_rev"))} is written. To accept it as it is now: hmu -p ${p} request move ${c} building --if-rev ${shown(at(v, "rev"))}\n`,
  );
}

export async function requestMove(
  env: Env,
  s: Scope,
  code: string,
  to: string,
  note?: string,
  ifRev?: number,
) {
  const p = project(s, env);
  if (to === "building") readFirst(ifRev, `hmu -p ${p} request show ${code}`);
  const now = ifRev === undefined ? await call(api.requestGet(s.client, p, code)) : null;
  const m: api.Move = { to, ifRev: rev(ifRev, now) };
  if (note !== undefined) m.note = note;
  const v = await call(api.requestMove(s.client, p, code, m));
  const text =
    at(v, "cancel_pending") === true
      ? `${code}: the cancel waits for a Ticket that is landing; the Request stays in ${stateOf(v)} until its result is known\n`
      : `${code} is in ${stateOf(v)}\n`;
  show(env, s, v, text);
}

export async function requestAnswer(
  env: Env,
  s: Scope,
  code: string,
  a: { round: number; ifRev: number; choices?: string; recommended?: boolean },
) {
  const answer = {
    round: a.round,
    if_rev: a.ifRev,
    choices: a.choices ?? null,
    recommended: a.recommended === true,
  };
  const v = await call(api.requestAnswer(s.client, project(s, env), code, answer));
  show(env, s, v, `${code}: answered round ${a.round}.\n`);
}

export async function requestReturn(env: Env, s: Scope, code: string, ifRev: number, note: string) {
  const v = await call(api.requestReturn(s.client, project(s, env), code, ifRev, note));
  show(env, s, v, `${code}: draft returned to the Coordinator.\n`);
}

export interface TicketNew {
  text?: string;
  file?: string;
  criterion?: string[];
  profile?: string;
  blockedBy?: string[];
  key?: string;
}

export async function ticketNew(env: Env, s: Scope, code: string, title: string[], o: TicketNew) {
  const body = {
    title: title.join(" "),
    text: textOf(o.text, o.file) ?? "",
    criteria: o.criterion ?? [],
    profile: o.profile ?? null,
    blocked_by: o.blockedBy ?? [],
  };
  const v = await call(api.ticketNew(s.client, project(s, env), code, body, o.key));
  show(env, s, v, `ticket ${maybeStr(v, "name") ?? "?"} is in ${stateOf(v)}\n`);
}

export async function ticketList(env: Env, s: Scope, code?: string) {
  const v = await call(api.board(s.client, project(s, env)));
  show(env, s, v, fmt.board(v, code, false));
}

export async function ticketShow(env: Env, s: Scope, name: string) {
  const [code, n] = named(name);
  const v = await call(api.ticketGet(s.client, project(s, env), code, n));
  show(env, s, v, fmt.ticket(v, env.var("TZ") || undefined));
}

export interface TicketEdit {
  title?: string;
  text?: string;
  file?: string;
  criterion?: string[];
  profile?: string;
  blockedBy?: string[];
  blocks?: boolean;
  ifRev?: number;
}

export async function ticketEdit(env: Env, s: Scope, name: string, o: TicketEdit) {
  const p = project(s, env);
  const [code, n] = named(name);
  if (o.blocks === false && (o.blockedBy ?? []).length > 0)
    throw usage("--blocked-by and --no-blocks exclude each other");
  const now = o.ifRev === undefined ? await call(api.ticketGet(s.client, p, code, n)) : null;
  // --no-blocks clears them; --blocked-by sets them; neither keeps them.
  let blocks = (o.blockedBy ?? []).length > 0 ? o.blockedBy : null;
  if (o.blocks === false) blocks = [];
  const criteria = (o.criterion ?? []).length > 0 ? o.criterion : null;
  const body = {
    if_rev: rev(o.ifRev, now),
    title: o.title ?? null,
    text: textOf(o.text, o.file) ?? null,
    criteria,
    profile: o.profile ?? null,
    blocked_by: blocks,
  };
  const v = await call(api.ticketEdit(s.client, p, code, n, body));
  show(env, s, v, `${name} is changed (in ${stateOf(v)})\n`);
}

export async function ticketMove(
  env: Env,
  s: Scope,
  name: string,
  to: string,
  note?: string,
  ifRev?: number,
) {
  if (to === "queue" && ifRev === undefined)
    throw usage("Read the Ticket and pass --if-rev N to retry its landing.");
  const v = await go(s, project(s, env), name, to, ifRev, note);
  show(env, s, v, moved(v));
}

export async function ticketTake(env: Env, s: Scope, name: string) {
  const v = await go(s, project(s, env), name, "running");
  show(env, s, v, moved(v));
}

export async function ticketAccept(
  env: Env,
  s: Scope,
  name: string,
  note?: string,
  ifRev?: number,
) {
  const p = project(s, env);
  readFirst(ifRev, `hmu -p ${p} ticket show ${name}`);
  const v = await go(s, p, name, "accepted", ifRev, note);
  show(env, s, v, moved(v));
}

export async function ticketReturn(env: Env, s: Scope, name: string, note: string, ifRev?: number) {
  const p = project(s, env);
  if (ifRev === undefined) {
    throw usage(
      `Say which revision you want to return: --if-rev N (hmu -p ${p} ticket show ${name} prints it as rev N).`,
    );
  }
  const v = await go(s, p, name, "ready", ifRev, note);
  const log = at(v, "log");
  const last = Array.isArray(log) ? log.at(-1) : undefined;
  const text =
    str(last, "from") === "review"
      ? `${maybeStr(v, "name") ?? "?"} is back in Ready for a fix (round ${shown(at(v, "fix_round"))})\n`
      : moved(v);
  show(env, s, v, text);
}

export async function board(env: Env, s: Scope) {
  const v = await call(api.board(s.client, project(s, env)));
  show(env, s, v, fmt.board(v, undefined, true));
}

export async function waiting(env: Env, s: Scope) {
  const v = await call(api.waiting(s.client, project(s, env)));
  show(env, s, v, fmt.waiting(v));
}

export async function fixRounds(env: Env, s: Scope, n?: number) {
  const path = `/v1/projects/${segment(project(s, env))}/fix-rounds`;
  const v = await call(
    n === undefined
      ? messages.getJson(s.client, path)
      : admin.putJson(s.client, path, { max_fix_rounds: n }),
  );
  show(
    env,
    s,
    v,
    `${shown(at(v, "max_fix_rounds"))} fix rounds, then a person decides (default ${shown(at(v, "default"))}).\n`,
  );
}

export async function queueEnroll(env: Env, s: Scope, agent: string, device: string, repo: string) {
  const p = project(s, env);
  const path = `/v1/projects/${segment(p)}/queue/devices/${segment(agent)}/${segment(device)}`;
  const v = await call(admin.putJson(s.client, path, { repo }));
  show(env, s, v, `Queue device enrolled for ${repo}. ${str(v, "note")}\n`);
}

export async function queueWithdraw(env: Env, s: Scope, ticket: string, ifRev: number) {
  const p = project(s, env);
  const t = work.parseTicketName(ticket);
  if (!t) throw usage("Name the Ticket as request#number.");
  const current = await call(api.ticketGet(s.client, p, t.code, t.n));
  if (str(current, "state") !== "queue" || at(current, "rev") !== ifRev) {
    throw usage("Read the Ticket again. Withdrawal requires its current Queue revision.");
  }
  const v = await go(s, p, ticket, "accepted", ifRev);
  show(env, s, v, `${ticket} is in Accepted.\n`);
}
