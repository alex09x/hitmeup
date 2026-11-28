/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Calls with bearer tokens and a project with two people
// (hitmeup-server tests/projects.rs helpers and tests/common/team.rs).

import { accountById } from "@hitmeup/store/src/server/accounts.ts";
import type { TestServer } from "./support.ts";

export type Json = Record<string, unknown> & { items?: Record<string, unknown>[] };

/** `method path` as `token`, with a JSON body when given. */
export function call(srv: TestServer, method: string, path: string, token: string, body?: unknown) {
  const headers: Record<string, string> = { "Hmu-Version": "1", authorization: `Bearer ${token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  return srv.send(path, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** The body of a successful answer. */
export async function ok(r: Promise<Response>): Promise<Json> {
  const res = await r;
  const text = await res.text();
  if (res.status < 200 || res.status > 299) throw new Error(`${res.status}: ${text}`);
  return text === "" ? {} : (JSON.parse(text) as Json);
}

/** A token on a new account `name`, and the account id. */
export function login(srv: TestServer, name: string): [string, string] {
  const a = srv.createAccount(name);
  return [srv.cliToken(a.id), a.id];
}

/** alex (owner of "shop") and bob (a member, via the fixture). */
export async function shop(
  srv: TestServer,
): Promise<{ alex: string; bob: string; pid: string; bobPid: string }> {
  const [alex] = login(srv, "alex");
  const [bob, bobAcc] = login(srv, "bob");
  const p = await ok(
    call(srv, "POST", "/v1/projects", alex, { name: "shop", display_name: "Shop" }),
  );
  const pid = String(p.id);
  const account = accountById(srv.db, bobAcc);
  if (account === null) throw new Error("no account");
  return { alex, bob, pid, bobPid: srv.addProjectMember(pid, account, "member") };
}
