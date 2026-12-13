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
// The board operations themselves are in board-ops.ts (they return the
// server's JSON and print nothing, so the MCP tools share them); this file
// reads the files, calls them and formats the result.
//
// A change is decided on the item as it is read just before, or on the
// revision given with --if-rev: when someone changed it meanwhile the server
// refuses (`work.stale`), and nothing is done twice.

import { readFileSync, statSync } from "node:fs";
import { admin, messages, segment } from "@hitmeup/client";
import { work } from "@hitmeup/proto";
import * as ops from "./board-ops.ts";
import { waitForWaiting } from "./board-wait.ts";
import { type Env, EXIT_TIMEOUT } from "./env.ts";
import { call, Failure, fail } from "./failure.ts";
import { printJson } from "./io.ts";
import { at, type Json, maybeStr, shown, str } from "./json.ts";
import { project, type Scope } from "./messages.ts";
import { diffText, ticketDiff as readDiff, repoPlaces } from "./ticket-diff.ts";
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

const moved = (v: Json) => `${maybeStr(v, "name") ?? "?"} is in ${stateOf(v)}\n`;

export interface RequestNew {
  text?: string;
  file?: string;
  code?: string;
  key?: string;
}

export async function requestNew(env: Env, s: Scope, chat: string, title: string[], o: RequestNew) {
  const p = project(s, env);
  const args: ops.RequestNewArgs = { chat, title: title.join(" ") };
  const text = textOf(o.text, o.file);
  if (text !== undefined) args.text = text;
  if (o.code !== undefined) args.code = o.code;
  if (o.key !== undefined) args.key = o.key;
  const v = await ops.requestNew(s.client, p, args);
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
  const v = await ops.requestList(s.client, project(s, env), state);
  show(env, s, v, fmt.requests(v));
}

export async function requestShow(env: Env, s: Scope, code: string) {
  const v = await ops.requestGet(s.client, project(s, env), code);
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
  const v = await ops.requestSpec(s.client, p, code, spec, ifRev);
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
  const v = await ops.requestMove(s.client, project(s, env), code, to, note, ifRev);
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
  const v = await ops.requestAnswer(s.client, project(s, env), code, a);
  show(env, s, v, `${code}: answered round ${a.round}.\n`);
}

export async function requestReturn(env: Env, s: Scope, code: string, ifRev: number, note: string) {
  const v = await ops.requestReturn(s.client, project(s, env), code, ifRev, note);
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
  const a: ops.TicketNewArgs = { title: title.join(" ") };
  const text = textOf(o.text, o.file);
  if (text !== undefined) a.text = text;
  if (o.criterion !== undefined) a.criteria = o.criterion;
  if (o.profile !== undefined) a.profile = o.profile;
  if (o.blockedBy !== undefined) a.blockedBy = o.blockedBy;
  if (o.key !== undefined) a.key = o.key;
  const v = await ops.ticketNew(s.client, project(s, env), code, a);
  show(env, s, v, `ticket ${maybeStr(v, "name") ?? "?"} is in ${stateOf(v)}\n`);
}

export async function ticketList(env: Env, s: Scope, code?: string) {
  // One board read; the formatter narrows the text to the Request, --json prints it whole.
  const v = await ops.ticketList(s.client, project(s, env));
  show(env, s, v, fmt.board(v, code, false));
}

export async function ticketShow(env: Env, s: Scope, name: string) {
  ops.named(name); // a malformed name is a usage error before the project is looked up
  const v = await ops.ticketGet(s.client, project(s, env), name);
  show(env, s, v, fmt.ticket(v, env.var("TZ") || undefined));
}

/** The candidate's change against its base, read from a repository on this machine. */
export async function ticketDiff(env: Env, s: Scope, name: string, repos: string[] = []) {
  ops.named(name);
  const p = project(s, env);
  const t = await ops.ticketGet(s.client, p, name);
  const d = await readDiff(t, repoPlaces(repos, env.configDir, p));
  show(env, s, d as unknown as Json, diffText(d));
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
  const a: ops.TicketEditArgs = {};
  if (o.title !== undefined) a.title = o.title;
  // The file is read late, as before: a bad name or flags and the revision lookup come first.
  if (o.text !== undefined || o.file !== undefined) a.text = () => textOf(o.text, o.file);
  if (o.criterion !== undefined) a.criteria = o.criterion;
  if (o.profile !== undefined) a.profile = o.profile;
  if (o.blockedBy !== undefined) a.blockedBy = o.blockedBy;
  if (o.blocks !== undefined) a.blocks = o.blocks;
  if (o.ifRev !== undefined) a.ifRev = o.ifRev;
  const v = await ops.ticketEdit(s.client, p, name, a);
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
  ops.moveCheck(to, ifRev); // the usage error comes before the project is looked up
  const v = await ops.ticketMove(s.client, project(s, env), name, to, note, ifRev);
  show(env, s, v, moved(v));
}

export async function ticketTake(env: Env, s: Scope, name: string) {
  const v = await ops.ticketTake(s.client, project(s, env), name);
  show(env, s, v, moved(v));
}

export async function ticketAccept(
  env: Env,
  s: Scope,
  name: string,
  note?: string,
  ifRev?: number,
) {
  const v = await ops.ticketAccept(s.client, project(s, env), name, note, ifRev);
  show(env, s, v, moved(v));
}

export async function ticketRequeue(env: Env, s: Scope, name: string, ifRev?: number) {
  const v = await ops.ticketRequeue(s.client, project(s, env), name, ifRev);
  show(env, s, v, moved(v));
}

export async function ticketReviewAgain(env: Env, s: Scope, name: string, ifRev?: number) {
  const v = await ops.ticketReviewAgain(s.client, project(s, env), name, ifRev);
  show(env, s, v, `${maybeStr(v, "name") ?? name}: review of the current candidate is scheduled\n`);
}

export async function ticketReturn(env: Env, s: Scope, name: string, note: string, ifRev?: number) {
  const v = await ops.ticketReturn(s.client, project(s, env), name, note, ifRev);
  const log = at(v, "log");
  const last = Array.isArray(log) ? log.at(-1) : undefined;
  const text =
    str(last, "from") === "review"
      ? `${maybeStr(v, "name") ?? "?"} is back in Ready for a fix (round ${shown(at(v, "fix_round"))})\n`
      : moved(v);
  show(env, s, v, text);
}

export async function board(env: Env, s: Scope) {
  const v = await ops.board(s.client, project(s, env));
  show(env, s, v, fmt.board(v, undefined, true));
}

export interface WaitingOpts {
  wait?: boolean;
  /** Seconds to wait for; without it --wait waits until something does. */
  timeout?: number;
}

export async function waiting(env: Env, s: Scope, o: WaitingOpts = {}) {
  const p = project(s, env);
  if (o.timeout !== undefined && o.wait !== true) throw usage("--timeout needs --wait");
  if (o.wait !== true) {
    const v = await ops.waiting(s.client, p);
    show(env, s, v, fmt.waiting(v));
    return;
  }
  // Without --timeout the wait is long but bounded (a day), never for ever; the poll is board-wait.ts.
  const timeoutS = o.timeout ?? 24 * 60 * 60;
  const v = await waitForWaiting(s.client, p, env, { timeoutS });
  if (v === undefined) {
    throw new Failure(
      EXIT_TIMEOUT,
      `nothing waited for you within ${timeoutS} seconds`,
      "client.wait_timeout",
    );
  }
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
  const current = await ops.ticketGet(s.client, p, ticket);
  if (str(current, "state") !== "queue" || at(current, "rev") !== ifRev) {
    throw usage("Read the Ticket again. Withdrawal requires its current Queue revision.");
  }
  const v = await ops.ticketGo(s.client, p, ticket, "accepted", ifRev);
  show(env, s, v, `${ticket} is in Accepted.\n`);
}
