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

import { accountById, accountByUsername } from "@hitmeup/store/src/server/accounts.ts";
import { type TestServer, testServer } from "./support.ts";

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

/** A token on the account `name` (made when the server has none: a second project on a server reuses its people), and the account id. */
export function login(srv: TestServer, name: string): [string, string] {
  const a = accountByUsername(srv.db, name) ?? srv.createAccount(name);
  return [srv.cliToken(a.id), a.id];
}

/** The bodies of a page of messages or deliveries. */
export const bodies = (v: Json) =>
  (v.items ?? []).map((m) => {
    const inner = m.message as Json | undefined;
    return String(m.body ?? inner?.body ?? "");
  });

/** The `shop` fixture: alex (owner), bob (developer), carol, dave; #ops = alex, bob, carol. */
export interface Team {
  srv: TestServer;
  pid: string;
  alex: string;
  bob: string;
  carol: string;
  dave: string;
  name: string;
  /** Account ids of bob, carol and dave. */
  accounts: string[];
  /** `POST /v1/projects/{name}/messages`. */
  send(token: string, body: unknown): Promise<Response>;
  /** A successful send: its reply. */
  sent(token: string, body: unknown): Promise<Json>;
  get(token: string, path: string): Promise<Response>;
  /** The inbox items for `q` (e.g. `?state=all`). */
  inbox(token: string, q: string): Promise<Json[]>;
  /** PUT a member into a group with a role. */
  join(group: string, who: string, role: string): Promise<void>;
  /** DELETE a member from a group. */
  leave(group: string, who: string): Promise<void>;
}

/** The team on `srv` (a test server with the wanted limits), project `name`. */
export async function team(srv: TestServer = testServer(), name = "shop"): Promise<Team> {
  const [alex] = login(srv, "alex");
  const p = await ok(call(srv, "POST", "/v1/projects", alex, { name }));
  const pid = String(p.id);
  const tokens: string[] = [];
  const accounts: string[] = [];
  for (const n of ["bob", "carol", "dave"]) {
    const [t, acc] = login(srv, n);
    const a = accountById(srv.db, acc);
    if (a === null) throw new Error("no account");
    srv.addProjectMember(pid, a, "member");
    tokens.push(t);
    accounts.push(acc);
  }
  const [bob = "", carol = "", dave = ""] = tokens;
  await ok(call(srv, "PATCH", `/v1/projects/${name}/members/bob`, alex, { roles: ["developer"] }));
  await ok(
    call(srv, "POST", `/v1/projects/${name}/groups`, alex, {
      name: "ops",
      members: ["@bob", "@carol"],
    }),
  );
  const member = async (method: string, group: string, who: string, body?: unknown) => {
    await ok(call(srv, method, `/v1/projects/${name}/groups/${group}/members/${who}`, alex, body));
  };
  const t: Team = {
    srv,
    pid,
    alex,
    bob,
    carol,
    dave,
    name,
    accounts,
    send: (token, body) => call(srv, "POST", `/v1/projects/${name}/messages`, token, body),
    sent: (token, body) => ok(t.send(token, body)),
    get: (token, path) => call(srv, "GET", path, token),
    inbox: async (token, q) => (await ok(t.get(token, `/v1/inbox${q}`))).items ?? [],
    join: (group, who, role) => member("PUT", group, who, { role }),
    leave: (group, who) => member("DELETE", group, who),
  };
  return t;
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
