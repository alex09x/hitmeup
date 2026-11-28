/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// How the network side says a failure (crates/hitmeup-desktop
// src/bridge_agent.rs `shown` and `waited`, bridge_projects.rs `said`,
// `uncertain` and `wait_out`).

import { type ClientError, messages } from "@hitmeup/client";
import { no, ok, type Res } from "../protocol.ts";
import type { Net, Target } from "./net.ts";

const ce = (e: unknown) => e as ClientError;

/** `e` said for people (`forbidden`: the server's 403 as the rule it is); an auth error also asks to sign in again. */
export function shown(net: Net, e: unknown, forbidden: string): string {
  if (ce(e).isAuth) net.failed("", e);
  return ce(e).server?.status === 403 ? forbidden : (e as Error).message;
}

/** The server's refusal `e` said for people (message and hint); a lost sign-in also asks to sign in again. */
export function said(net: Net, e: unknown): string {
  if (ce(e).isAuth) net.failed("", e);
  const s = ce(e).server;
  if (s === undefined) return (e as Error).message;
  return s.hint ? `${s.message} ${s.hint}` : s.message;
}

/** Whether the server may have done what `e` answers (no answer, a broken one, or a server error). */
export function uncertain(e: unknown): boolean {
  const k = ce(e).kind;
  if (k === "server") return (ce(e).server?.status ?? 0) >= 500;
  return k === "transport" || k === "protocol" || k === undefined;
}

/** Sleep until `left` says nothing is left to wait, in chunks of at most ten minutes, checked again after each. */
export async function waitOut(left: () => number | undefined): Promise<void> {
  for (let d = left(); d !== undefined && d > 0; d = left())
    await new Promise((r) => setTimeout(r, Math.min(d, 600_000)));
}

/**
 * A periodic read under target `t`'s typed wait: while it waits the server is
 * not asked; a failure makes it wait; a success ends the wait. A refusal
 * (403) or a lost sign-in is an answer, not a wait.
 */
export async function waited(
  net: Net,
  t: Target,
  path: string,
  forbidden: string,
): Promise<Res<unknown>> {
  const left = net.waitLeft(t);
  if (left !== undefined)
    return no(`Busy; asked again in ${Math.max(Math.floor(left / 1000), 1)} s.`);
  try {
    const v = await messages.getJson(net.client, path);
    net.loaded(t);
    return ok(v);
  } catch (e) {
    const refused = ce(e).isAuth || ce(e).server?.status === 403;
    if (!refused) net.hold(t, e);
    return no(shown(net, e, forbidden));
  }
}

/** A path segment. */
export const seg = (s: string) => encodeURIComponent(s);
