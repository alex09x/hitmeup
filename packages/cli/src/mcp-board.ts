/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board tools of `hmu mcp`: each call is one of the shared board
// operations (board-ops.ts) made as the agent, so the same rights and the
// same refusals apply as for the CLI. The server's error (code, message,
// hint; `work.stale` for a wrong revision) comes back as the tool error.

import type { Client } from "@hitmeup/client";
import * as ops from "./board-ops.ts";
import { MAX_WAIT_S, waitForWaiting } from "./board-wait.ts";
import type { Env } from "./env.ts";
import { fail } from "./failure.ts";
import { at, type Json, list, maybeStr } from "./json.ts";
import { loadLimits } from "./route-config.ts";
import { repoPlaces, ticketDiff } from "./ticket-diff.ts";

const BOARD_NAMES = new Set([
  "board",
  "waiting",
  "request_list",
  "request_show",
  "request_new",
  "request_spec",
  "request_answer",
  "request_return",
  "request_move",
  "ticket_list",
  "ticket_show",
  "ticket_new",
  "ticket_edit",
  "ticket_move",
  "ticket_take",
  "ticket_accept",
  "ticket_return",
  "ticket_diff",
  "wait",
]);

export const isBoardTool = (name: string) => BOARD_NAMES.has(name);

const s = (a: Json, k: string): string => {
  const v = maybeStr(a, k);
  if (!v) throw fail("client.usage", `\`${k}\` is required (a string)`);
  return v;
};
const os = (a: Json, k: string) => maybeStr(a, k) || undefined;
const on = (a: Json, k: string): number | undefined => {
  const v = at(a, k);
  return typeof v === "number" ? v : undefined;
};
const strs = (a: Json, k: string): string[] | undefined => {
  const v = at(a, k);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined;
};

/** Set `o[k]` when `v` is given. */
function put<T extends object, K extends keyof T>(o: T, k: K, v: T[K] | undefined): void {
  if (v !== undefined) o[k] = v;
}

/** The board narrowed to one Request, as the CLI narrows its text. */
function narrowed(v: Json, request: string): Json {
  const lower = (x: string) => x.toLowerCase();
  const requests = list(v, "requests").filter(
    (r) => lower(maybeStr(r, "code") ?? "") === lower(request),
  );
  return { ...(v as Record<string, Json>), requests };
}

/** This machine's side of the two local tools: the environment and the project's name. */
export interface Local {
  env: Env;
  /** The project's name (the Runner's mirrors are kept under it), not its id. */
  project: string;
}

/** The default wait of the `wait` tool, in seconds. */
export const DEFAULT_WAIT_S = 30;

/** `wait`: the waiting items, or a timed-out result (not an error) after the capped time. */
async function waitTool(c: Client, p: string, a: Json, env: Env): Promise<Json> {
  const asked = on(a, "timeout_s") ?? DEFAULT_WAIT_S;
  const timeoutS = Math.min(Math.max(asked, 0), MAX_WAIT_S);
  const v = await waitForWaiting(c, p, env, { timeoutS });
  if (v === undefined) {
    return { timed_out: true, waited_s: timeoutS, capped: asked > MAX_WAIT_S, items: [] };
  }
  return { ...(v as Record<string, Json>), timed_out: false };
}

/** `ticket_diff`: the candidate's change, read from a Git repository on this machine. */
async function diffTool(c: Client, p: string, a: Json, local: Local): Promise<Json> {
  const { env } = local;
  const t = await ops.ticketGet(c, p, s(a, "name"));
  let worktrees: string | undefined;
  try {
    worktrees = loadLimits(env.configDir, env.var).worktrees;
  } catch {
    // An unreadable routing file only means no clone folder is known.
  }
  // No path comes from the caller: the places are this machine's own, with the folder the
  // server runs in (a clone being worked in), as for the CLI.
  const places = repoPlaces([], env.configDir, local.project, worktrees, process.cwd());
  return (await ticketDiff(t, places)) as unknown as Json;
}

/** Run board tool `name` as the client's agent in project `p`. */
export async function callBoardTool(
  c: Client,
  p: string,
  name: string,
  a: Json,
  local?: Local,
): Promise<Json> {
  switch (name) {
    case "ticket_diff":
    case "wait":
      if (local === undefined) throw fail("client.usage", `${name} needs the local environment`);
      return name === "wait" ? waitTool(c, p, a, local.env) : diffTool(c, p, a, local);
    case "board":
      return ops.board(c, p);
    case "waiting":
      return ops.waiting(c, p);
    case "request_list":
      return ops.requestList(c, p, os(a, "state"));
    case "request_show":
      return ops.requestGet(c, p, s(a, "code"));
    case "request_new": {
      const n: ops.RequestNewArgs = { chat: s(a, "chat"), title: s(a, "title") };
      put(n, "code", os(a, "code"));
      put(n, "text", maybeStr(a, "text"));
      put(n, "key", os(a, "key"));
      return ops.requestNew(c, p, n);
    }
    case "request_spec":
      return ops.requestSpec(c, p, s(a, "code"), s(a, "spec"), on(a, "if_rev"));
    case "request_answer": {
      // As the CLI: the choices or `recommended`, one of them, before any request.
      if ((os(a, "choices") === undefined) === (at(a, "recommended") !== true)) {
        throw fail("client.usage", "give the choices (1b, 2a) or `recommended: true`, not both");
      }
      const n: ops.AnswerArgs = { round: on(a, "round") ?? 0, ifRev: on(a, "if_rev") ?? 0 };
      put(n, "choices", os(a, "choices"));
      put(n, "recommended", at(a, "recommended") === true ? true : undefined);
      return ops.requestAnswer(c, p, s(a, "code"), n);
    }
    case "request_return":
      return ops.requestReturn(c, p, s(a, "code"), on(a, "if_rev") ?? 0, s(a, "note"));
    case "request_move":
      return ops.requestMove(c, p, s(a, "code"), s(a, "to"), os(a, "note"), on(a, "if_rev"));
    case "ticket_list": {
      const v = await ops.ticketList(c, p);
      const only = os(a, "request");
      return only === undefined ? v : narrowed(v, only);
    }
    case "ticket_show":
      return ops.ticketGet(c, p, s(a, "name"));
    case "ticket_new": {
      const n: ops.TicketNewArgs = { title: s(a, "title") };
      put(n, "text", maybeStr(a, "text"));
      put(n, "criteria", strs(a, "criteria"));
      put(n, "profile", os(a, "profile"));
      put(n, "blockedBy", strs(a, "blocked_by"));
      put(n, "key", os(a, "key"));
      return ops.ticketNew(c, p, s(a, "request"), n);
    }
    case "ticket_edit": {
      // The shared operation reads an empty array as "not given": refuse it here.
      if (strs(a, "criteria")?.length === 0) {
        throw fail("client.usage", "`criteria` is empty: give at least one, or leave it out");
      }
      if (strs(a, "blocked_by")?.length === 0) {
        throw fail(
          "client.usage",
          "`blocked_by` is empty: give at least one, or `no_blocks: true`",
        );
      }
      const n: ops.TicketEditArgs = {};
      put(n, "title", os(a, "title"));
      put(n, "text", maybeStr(a, "text"));
      put(n, "criteria", strs(a, "criteria"));
      put(n, "profile", maybeStr(a, "profile"));
      put(n, "blockedBy", strs(a, "blocked_by"));
      if (at(a, "no_blocks") === true) n.blocks = false;
      put(n, "ifRev", on(a, "if_rev"));
      return ops.ticketEdit(c, p, s(a, "name"), n);
    }
    case "ticket_move":
      return ops.ticketMove(c, p, s(a, "name"), s(a, "to"), os(a, "note"), on(a, "if_rev"));
    case "ticket_take":
      return ops.ticketTake(c, p, s(a, "name"));
    case "ticket_accept":
      return ops.ticketAccept(c, p, s(a, "name"), os(a, "note"), on(a, "if_rev"));
    case "ticket_return":
      return ops.ticketReturn(c, p, s(a, "name"), s(a, "note"), on(a, "if_rev"));
    default:
      throw fail("client.usage", `no tool ${name}`);
  }
}
