/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The message commands (crates/hmu/src/messages.rs): send, ask, results,
// reply, inbox, read, ack, take, chat, thread, trace, proposal, edit, delete,
// pin and retention. Each runs in one project (--project or $HMU_PROJECT);
// the inbox spans projects unless one is given.

import { admin, messages as api, type Client, ClientError, segment } from "@hitmeup/client";
import { DEFAULT_LIMITS } from "@hitmeup/proto";
import type { Env } from "./env.ts";
import { call, fail } from "./failure.ts";
import * as files from "./files.ts";
import { printJson } from "./io.ts";
import { at, type Json, list, maybeStr, str } from "./json.ts";
import * as fmt from "./msgfmt.ts";

/** Where a message command runs: the client, the project as given, and the agent of --as. */
export interface Scope {
  client: Client;
  project: string | undefined;
  /** Every --project given, in order; `ticket ask` reads its target from them. */
  projects?: string[];
  as: string | undefined;
  json: boolean;
}

/** The project of a command: --project, else $HMU_PROJECT. */
export function project(s: Scope, env: Env): string {
  const p = s.project ?? env.var("HMU_PROJECT");
  if (p === undefined || p === "") {
    throw fail("client.no_project", "which project? Pass --project <name> or set HMU_PROJECT.");
  }
  return p;
}

const out = (env: Env, s: Scope, v: Json, text: (v: Json) => string) =>
  s.json ? printJson(env, v) : env.out(text(v));

/** The command that repeats this one's selection, for printed hints. */
const hint = (s: Scope, p: string) =>
  s.as === undefined ? `hmu -p ${p}` : `hmu --as ${s.as} -p ${p}`;

/** A send's line: a proposal (into another project's chat) or the message sent. */
const sentLine = (v: Json, cmd: string) =>
  typeof at(v, "proposal") === "object" && at(v, "proposal") !== null
    ? fmt.queued(at(v, "proposal"), cmd)
    : fmt.sent(v);

/** The chat to reply in: `#name` for a group, the thread id for a DM. */
export function replyChat(m: Json): string {
  const c = at(m, "chat");
  return str(c, "kind") === "dm" ? str(c, "id") : `#${str(c, "name")}`;
}

/**
 * The `request` of a reply: an answer to an A2A request (its sender a peer)
 * is the task's progress, or with `final` its end. Undefined for an ordinary reply.
 */
export function taskAnswer(parent: Json, id: string, final: boolean, failed: boolean) {
  const a2a = str(at(parent, "from"), "kind") === "a2a";
  if (!a2a && !final) return undefined;
  return { id, final, state: final && failed ? "failed" : null };
}

/**
 * `ask '#ops:agents' …`: a selector names whom to ask in a group; it goes as
 * that group with the selector as `notify` (an explicit --notify wins).
 */
export function selectorChat(chat: string, notify?: string): [string, string | undefined] {
  const colon = chat.indexOf(":");
  if (colon >= 0 && chat.startsWith("#") && colon + 1 < chat.length) {
    return [chat.slice(0, colon), notify ?? chat];
  }
  return [chat, notify];
}

/** Names of the caller's projects by id; empty when the caller cannot list them. */
export async function projectNames(c: Client): Promise<fmt.ProjectNames> {
  try {
    const v = await admin.projects(c);
    return new Map(list(v, "items").map((p) => [str(p, "id"), str(p, "name")]));
  } catch {
    return new Map();
  }
}

export interface SendArgs {
  chat: string;
  body: string[];
  file?: string[];
  ttl?: string;
  notify?: string;
  wakeAll?: boolean;
  priority?: string;
  replyTo?: string;
  key?: string;
}

export async function send(env: Env, s: Scope, a: SendArgs): Promise<void> {
  const p = project(s, env);
  const attachments = [];
  for (const f of a.file ?? []) attachments.push(await files.upload(s.client, p, f));
  const req = {
    chat: a.chat,
    body: a.body.join(" "),
    notify: a.notify ?? null,
    wake: a.wakeAll ? "all" : null,
    priority: a.priority ?? null,
    reply_to: a.replyTo ?? null,
    attachments,
    ttl: a.ttl ?? null,
  };
  const v = await call(api.send(s.client, p, req, a.key));
  out(env, s, v, (v) => sentLine(v, hint(s, p)));
}

export interface AskArgs {
  chat: string;
  body: string[];
  collect: string;
  notify?: string;
  key?: string;
}

export async function ask(env: Env, s: Scope, a: AskArgs): Promise<void> {
  const p = project(s, env);
  const [chat, notify] = selectorChat(a.chat, a.notify);
  const req = { chat, body: a.body.join(" "), notify: notify ?? null, collect: a.collect };
  const v = await call(api.send(s.client, p, req, a.key));
  // Into another project's chat it is a proposal.
  out(env, s, v, (v) =>
    at(v, "proposal") ? fmt.queued(at(v, "proposal"), hint(s, p)) : fmt.asked(v, p),
  );
}

/** Every page of respondents of an `ask`, one request each. */
export async function results(env: Env, s: Scope, id: string): Promise<void> {
  const p = project(s, env);
  let v = (await call(api.collection(s.client, p, id))) as Record<string, Json>;
  const all = [...list(v, "respondents")];
  for (let next = maybeStr(v, "next"); next !== undefined; next = maybeStr(v, "next")) {
    v = (await call(api.collection(s.client, p, id, next))) as Record<string, Json>;
    all.push(...list(v, "respondents"));
  }
  out(env, s, { ...v, respondents: all, next: null }, fmt.results);
}

export async function reply(
  env: Env,
  s: Scope,
  id: string,
  words: string[],
  final: boolean,
  failed: boolean,
) {
  const p = project(s, env);
  const parent = await call(api.getMessage(s.client, p, id));
  const req: Record<string, Json> = {
    chat: replyChat(parent),
    body: words.join(" "),
    reply_to: id,
  };
  const task = taskAnswer(parent, id, final, failed);
  if (task) req.request = task;
  const v = await call(api.send(s.client, p, req));
  out(env, s, v, (v) => sentLine(v, hint(s, p)));
}

export interface InboxArgs {
  all?: boolean;
  wake?: boolean;
  passive?: boolean;
  limit?: number;
  cursor?: string;
}

export async function inbox(env: Env, s: Scope, a: InboxArgs): Promise<void> {
  const q: api.InboxQuery = {};
  if (a.all) q.all = true;
  if (a.wake) q.attention = "wake";
  else if (a.passive) q.attention = "passive";
  const p = s.project ?? env.var("HMU_PROJECT");
  if (p !== undefined) q.project = p;
  if (a.limit !== undefined) q.limit = a.limit;
  if (a.cursor !== undefined) q.cursor = a.cursor;
  const v = await call(api.inbox(s.client, q));
  const names = s.json ? new Map() : await projectNames(s.client);
  out(env, s, v, (v) => fmt.inbox(v, names));
}

/** Show a message and mark it read; with `file`, print that attachment raw instead. */
export async function read(
  env: Env,
  s: Scope,
  id: string,
  file: string | undefined,
  raw: (b: Uint8Array) => void,
) {
  const p = project(s, env);
  const m = await call(api.getMessage(s.client, p, id));
  if (file !== undefined) {
    raw(await files.content(s.client, p, m, file, DEFAULT_LIMITS.attachmentBytes));
    return;
  }
  // Reading marks your delivery read, when you have one; it takes nothing.
  try {
    await api.delivery(s.client, p, id, "read");
  } catch (e) {
    if (!(e instanceof ClientError && e.code === "address.not_found"))
      await call(Promise.reject(e));
  }
  out(env, s, m, (m) => fmt.message(m, p));
}

export async function ack(env: Env, s: Scope, ids: string[]): Promise<void> {
  const p = project(s, env);
  const items = [];
  for (const id of ids) items.push(await call(api.delivery(s.client, p, id, "ack")));
  out(env, s, { items }, (v) =>
    list(v, "items")
      .map((d) => `acked ${str(d, "message_id")}\n`)
      .join(""),
  );
}

export async function take(env: Env, s: Scope, id: string): Promise<void> {
  const p = project(s, env);
  const v = await call(api.delivery(s.client, p, id, "take"));
  out(env, s, v, (v) => `taken ${str(v, "message_id")} by ${str(v, "taken_by")}\n`);
}

export async function chat(env: Env, s: Scope, name: string, limit?: number, before?: number) {
  const p = project(s, env);
  out(env, s, await call(api.chat(s.client, p, name, before, limit)), fmt.history);
}

/** Any message of a thread: its thread (root) first. */
export async function thread(env: Env, s: Scope, id: string): Promise<void> {
  const p = project(s, env);
  const m = await call(api.getMessage(s.client, p, id));
  out(env, s, await call(api.thread(s.client, p, maybeStr(m, "thread") ?? id)), fmt.history);
}

export async function trace(env: Env, s: Scope, id: string): Promise<void> {
  const p = project(s, env);
  out(env, s, await call(api.trace(s.client, p, id)), fmt.trace);
}

export async function proposal(env: Env, s: Scope, id: string): Promise<void> {
  const p = project(s, env);
  const v = await call(api.proposal(s.client, p, id));
  out(env, s, v, (v) => fmt.proposal(v, hint(s, p)));
}

export async function edit(env: Env, s: Scope, id: string, words: string[]): Promise<void> {
  const p = project(s, env);
  const v = await call(api.edit(s.client, p, id, words.join(" ")));
  out(env, s, v, (m) => `edited ${str(m, "id")}\n`);
}

export async function remove(env: Env, s: Scope, id: string): Promise<void> {
  const p = project(s, env);
  await call(api.remove(s.client, p, id));
  out(env, s, { deleted: id }, () => `deleted ${id}\n`);
}

export async function pin(env: Env, s: Scope, id: string, off: boolean): Promise<void> {
  const p = project(s, env);
  const v = await call(api.pin(s.client, p, id, !off));
  out(
    env,
    s,
    v,
    (v) => `${at(v, "pinned") === true ? "pinned" : "unpinned"} ${str(v, "message_id")}\n`,
  );
}

/** Retention of the project or one chat; with `set`, change it. */
export async function retention(
  env: Env,
  s: Scope,
  chatName: string | undefined,
  set?: { messages?: string; attachments?: string },
) {
  const p = project(s, env);
  const base = `/v1/projects/${segment(p)}`;
  const path =
    chatName === undefined ? `${base}/retention` : `${base}/chats/${segment(chatName)}/retention`;
  const body = set && { messages: set.messages ?? null, attachments: set.attachments ?? null };
  const v = await call(body ? admin.putJson(s.client, path, body) : api.getJson(s.client, path));
  out(env, s, v, fmt.retention);
}
