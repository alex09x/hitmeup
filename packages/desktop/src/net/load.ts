/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The loads (crates/hitmeup-desktop src/bridge_load.rs). The inbox: every
// page of the active wake work, up to a budget; past it, what was loaded is
// shown and the rest is said to wait on the server (never retried as a
// failure). The open chat: only the load that still owns it settles it or
// says anything; only a definite refusal drops it. A chat list or the
// members of a project that is gone make the stream find the projects again.

import { type ClientError, messages } from "@hitmeup/client";
import type { ChatKey } from "@hitmeup/desktop-core";
import type { Net, Target } from "./net.ts";

/** Chat or project `e` can no longer be read (not merely unreachable). */
export function unreadable(e: unknown): boolean {
  const s = (e as ClientError).server;
  return s !== undefined && !s.retryable && (s.status === 403 || s.status === 404);
}

const isAuth = (e: unknown) => (e as ClientError).isAuth === true;

/** Load `t` (the targets only asked by the desk are never marked). */
export async function load(net: Net, t: Target): Promise<void> {
  if (t[0] === "inbox") await loadInbox(net);
  else if (t[0] === "open") await loadOpen(net);
  else if (t[0] === "list") await chats(net, t[1]);
  else if (t[0] === "members") await members(net, t[1]);
}

/** A project's answer for target `t`: the value on success. */
async function answer(
  net: Net,
  t: Target,
  what: string,
  ask: () => Promise<unknown>,
): Promise<unknown> {
  try {
    const v = await ask();
    net.loaded(t);
    return v;
  } catch (e) {
    // The project is gone: the stream finds the projects again.
    if (unreadable(e)) net.rediscover.notifyOne();
    else {
      net.failed(what, e);
      if (!isAuth(e)) net.defer(t, e);
    }
    return undefined;
  }
}

async function chats(net: Net, project: string): Promise<void> {
  const askedAt = net.epoch;
  let r: { v: unknown } | { e: unknown };
  try {
    r = { v: await messages.chats(net.client, project) };
  } catch (e) {
    r = { e };
  }
  // The projects were found again meanwhile: this list may be older than what the person may read now.
  if (net.epoch !== askedAt) return net.mark(["list", project]);
  const v = await answer(net, ["list", project], "chat list", async () => {
    if ("e" in r) throw r.e;
    return r.v;
  });
  if (v !== undefined) net.send({ e: "chats", project, chats: v });
}

async function members(net: Net, project: string): Promise<void> {
  const path = `/v1/projects/${encodeURIComponent(project)}/members`;
  const v = await answer(net, ["members", project], "members", () =>
    messages.getJson(net.client, path),
  );
  if (v !== undefined) net.send({ e: "members", project, members: v });
}

/** The pages of the active wake work, and whether the budget stopped them before the end. */
async function inboxPages(net: Net): Promise<[unknown[], boolean]> {
  const q: messages.InboxQuery = { attention: "wake", active: true, limit: net.tuning.inboxPage };
  const pages: unknown[] = [];
  for (let i = 0; i < net.tuning.inboxPages; i++) {
    const page = (await messages.inbox(net.client, q)) as { next?: unknown };
    pages.push(page);
    if (typeof page?.next !== "string") return [pages, false];
    q.cursor = page.next;
  }
  return [pages, true];
}

async function loadInbox(net: Net): Promise<void> {
  const l = net.live.beginInbox();
  try {
    const [pages, more] = await inboxPages(net);
    net.live.finishInbox(l, pages, more);
    net.loaded(["inbox"]);
    if (more) {
      const n = net.tuning.inboxPage * net.tuning.inboxPages;
      net.send({
        e: "status",
        line: `The newest ${n} things for you are shown; more wait on the server.`,
      });
    }
  } catch (e) {
    net.live.abandon(l);
    net.failed("inbox", e);
    if (!isAuth(e)) net.defer(["inbox"], e);
  }
  net.changed();
}

/** Load the open chat's newest page. */
export async function loadOpen(net: Net): Promise<void> {
  const row = net.open();
  if (row === undefined) return;
  const key = row.key as ChatKey;
  const l = net.live.beginChat(key);
  let page: unknown;
  let err: unknown;
  try {
    page = await messages.chat(net.client, key[0], String(row.reference));
  } catch (e) {
    err = e;
  }
  if (err !== undefined && isAuth(err)) {
    net.live.abandon(l);
    net.failed("chat", err);
    return;
  }
  const settled = net.live.settleChat(l, err === undefined ? { page } : { gone: unreadable(err) });
  const why = err === undefined ? "" : (err as Error).message;
  if (settled === "loaded") {
    net.loaded(["open"]);
    net.send({ e: "chat_loaded", key });
  } else if (settled === "gone") net.send({ e: "chat_failed", key, why, gone: true });
  else if (settled === "retry") {
    net.send({ e: "chat_failed", key, why, gone: false });
    if (err !== undefined) net.defer(["open"], err);
  }
  // Stale: a newer load or drop owns the chat; nothing to say.
  net.changed();
}
