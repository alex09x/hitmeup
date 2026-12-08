/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The cross-project ask from the command line (no Rust reference):
// `hmu ticket ask|withdraw|thread` on the asking side (by Ticket) and
// `hmu request thread` on the asked side (by Request).
//
// A repeated `ticket ask` is the same ask: unless --key is given, the key is
// made from what is asked (Ticket, project, title, text), so a retry after a
// lost reply does not send a second ask. To ask the same thing again after the
// first ask ended, give a new --key.

import { createHash } from "node:crypto";
import { work as api } from "@hitmeup/client";
import { ulid } from "@hitmeup/proto";
import * as ops from "./board-ops.ts";
import type { Env } from "./env.ts";
import { call, fail } from "./failure.ts";
import { printJson } from "./io.ts";
import { at, type Json, list, maybeStr, str } from "./json.ts";
import { project, type Scope } from "./messages.ts";
import { textOf } from "./work-cmd.ts";
import { threadText } from "./work-fmt-ask.ts";

const show = (env: Env, s: Scope, v: Json, text: string) =>
  s.json ? printJson(env, v) : env.out(text);

export interface AskOpts {
  to?: string;
  title: string;
  file?: string;
  key?: string;
  /** The earlier ask to the same project that this one objects to. */
  previous?: string;
  ifRev?: number;
}

/** The key a repeat of the same command makes again. */
function sameAsk(p: string, name: string, o: AskOpts, text: string): string {
  const h = createHash("sha256");
  for (const part of [
    p,
    name,
    o.to,
    o.title,
    text,
    ...(o.previous === undefined ? [] : [o.previous]),
  ])
    h.update(`${part}\0`);
  return `cli-${h.digest("hex").slice(0, 40)}`;
}

/**
 * How long `ticket ask` waits for B's Request code ($HMU_ASK_WAIT_MS, default
 * 5 s). 0 means do not wait: print the pending ask and succeed. When a wait
 * runs out without the code the command fails (see below).
 */
function waitMs(env: Env): number {
  const n = Number(env.var("HMU_ASK_WAIT_MS") ?? "5000");
  return Number.isFinite(n) && n >= 0 ? n : 5000;
}

/**
 * The working project and the asked project. The asked one is --to, else the
 * last --project; with two --project values the first is the working project
 * (`-p A ticket ask T --project B`), with one it is $HMU_PROJECT's.
 */
function places(env: Env, s: Scope, o: AskOpts): [string, string] {
  const given = s.projects ?? [];
  const to = o.to ?? (given.length > 0 ? given[given.length - 1] : undefined);
  if (to === undefined) throw fail("client.usage", "which project to ask? Pass --project <name>");
  if (given.length > 1) return [given[0] ?? to, to];
  if (o.to !== undefined) return [project(s, env), to];
  const home = env.var("HMU_PROJECT");
  if (home === undefined || home === "") {
    throw fail(
      "client.no_project",
      "which project is the Ticket in? Pass -p <name> before the command, or set HMU_PROJECT.",
    );
  }
  return [home, to];
}

/** What a Ticket's ask waits for: `B/<code>` once B's Request is known, else the project. */
function target(ask: unknown): string {
  const code = maybeStr(ask, "waits_for");
  if (code !== undefined) return code;
  return `${maybeStr(ask, "project") ?? "?"} (its Request code is not known yet)`;
}

/** Send an ask from Ticket `name` to a linked project. */
export async function ticketAsk(env: Env, s: Scope, name: string, words: string[], o: AskOpts) {
  const [code, n] = ops.named(name);
  if (words.length > 0 && o.file !== undefined) {
    throw fail("client.usage", "--file and words exclude each other");
  }
  const [p, to] = places(env, s, o);
  const text = textOf(words.length === 0 ? undefined : words.join(" "), o.file) ?? "";
  const body: Record<string, unknown> = {
    project: to,
    title: o.title,
    text,
    idempotency_key: o.key ?? sameAsk(p, name, { ...o, to }, text),
  };
  if (o.ifRev !== undefined) body.if_rev = o.ifRev;
  if (o.previous !== undefined) body.previous = o.previous;
  const v = await call(api.ticketAsk(s.client, p, code, n, body));
  let ask = at(v, "ask");
  // The Request code comes back from B once the offer is delivered: wait a
  // moment for it, so the command can print B/<code>.
  const wait = waitMs(env);
  const until = Date.now() + wait;
  while (maybeStr(ask, "waits_for") === undefined && Date.now() < until) {
    await new Promise((r) => setTimeout(r, 200));
    const t = await call(api.ticketGet(s.client, p, code, n));
    ask = at(t, "ask") ?? ask;
  }
  show(
    env,
    s,
    typeof v === "object" && v !== null ? { ...v, ask } : v,
    `${name} asked ${maybeStr(ask, "project") ?? o.to}: waits for ${target(ask)}` +
      `${maybeStr(ask, "state") === undefined ? "" : ` (${str(ask, "state")})`}\n`,
  );
  // Still no B/<code> after waiting: the ask is sent and kept (the outbox
  // retries), but the command did not get what it promised, so it fails. The
  // code is read later with `ticket show`, or by repeating this command.
  if (wait > 0 && maybeStr(ask, "waits_for") === undefined) {
    throw fail(
      "client.ask_pending",
      `the ask is sent, but ${maybeStr(ask, "project") ?? "the project"} has not returned its Request code yet. ` +
        `It is retried; read the code with \`hmu ticket show ${name}\`, ` +
        `or repeat this command (it does not send a second ask). Set HMU_ASK_WAIT_MS to wait longer.`,
    );
  }
}

/** Take back the open ask of Ticket `name`. */
export async function ticketWithdraw(env: Env, s: Scope, name: string, ifRev?: number) {
  const [code, n] = ops.named(name);
  const body = ifRev === undefined ? {} : { if_rev: ifRev };
  const v = await call(api.ticketAskWithdraw(s.client, project(s, env), code, n, body));
  const who = maybeStr(at(v, "ask"), "project") ?? "the project";
  show(env, s, v, `${name} withdrew its ask to ${who}; it is in ${str(v, "state")}\n`);
}

/** Decide the ask of Ticket `name` that stopped at the round limit: `accept` the answer, or order the `work`. */
export async function ticketDecide(
  env: Env,
  s: Scope,
  name: string,
  decision: string,
  ifRev?: number,
) {
  if (decision !== "accept" && decision !== "work") {
    throw fail(
      "client.usage",
      "decide `accept` (take the answer of the other project) or `work` (order it)",
    );
  }
  const [code, n] = ops.named(name);
  const body: Record<string, unknown> = { decision };
  if (ifRev !== undefined) body.if_rev = ifRev;
  const v = await call(api.ticketAskDecide(s.client, project(s, env), code, n, body));
  const who = maybeStr(at(v, "ask"), "project") ?? "the project";
  show(
    env,
    s,
    v,
    decision === "accept"
      ? `${name} accepted the answer of ${who}; it is in ${str(v, "state")}\n`
      : `${name} ordered ${who} to do the work; it waits for it\n`,
  );
}

/** The text of a message from words or --file; it must not be empty. */
function message(words: string[], file?: string): string {
  if (words.length > 0 && file !== undefined) {
    throw fail("client.usage", "--file and words exclude each other");
  }
  const text = textOf(words.length === 0 ? undefined : words.join(" "), file);
  if (text === undefined || text.trim() === "") {
    throw fail("client.usage", "give the message as words or with --file");
  }
  return text;
}

const listed = (env: Env, s: Scope, v: Json) => show(env, s, v, threadText(list(v, "messages")));

const posted = (env: Env, s: Scope, v: Json) =>
  show(
    env,
    s,
    v,
    `posted${at(v, "pos") === null ? " (pending until the asked project numbers it)" : ""}\n`,
  );

/** The thread of the ask of Ticket `name`. */
export async function ticketThread(env: Env, s: Scope, name: string) {
  const [code, n] = ops.named(name);
  listed(env, s, await call(api.ticketThread(s.client, project(s, env), code, n)));
}

/** Post to the thread of the ask of Ticket `name`. */
export async function ticketPost(env: Env, s: Scope, name: string, words: string[], file?: string) {
  const [code, n] = ops.named(name);
  const body = { body: message(words, file), message: ulid() };
  posted(env, s, await call(api.ticketThreadPost(s.client, project(s, env), code, n, body)));
}

/** The thread of the ask Request `code` came in by. */
export async function requestThread(env: Env, s: Scope, code: string) {
  listed(env, s, await call(api.requestThread(s.client, project(s, env), code)));
}

/** Post to the thread of the ask Request `code` came in by. */
export async function requestPost(
  env: Env,
  s: Scope,
  code: string,
  words: string[],
  file?: string,
) {
  const body = { body: message(words, file), message: ulid() };
  posted(env, s, await call(api.requestThreadPost(s.client, project(s, env), code, body)));
}
