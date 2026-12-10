/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A real server for the desktop logic's tests (crates/hitmeup-desktop-core/
// tests/common/mod.rs): alex signed in through the desktop flow, a project
// `shop` with bob signed in as a CLI.

import { afterAll } from "bun:test";
import { admin, Client, login } from "@hitmeup/client";
import { type ManualClock, manualClock } from "@hitmeup/server/src/clock.ts";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { startTestHmud, type TestHmud } from "@hitmeup/server/src/testing.ts";
import { read } from "@hitmeup/store/src/conn.ts";
import type { Account } from "@hitmeup/store/src/server/accounts.ts";
import * as session from "../src/session.ts";

export type Srv = TestHmud & { clock: ManualClock };

/** A fresh server with a manual clock, stopped after the test that started it. */
export function server(): Srv {
  const srv = startTestHmud({ clock: manualClock() }) as Srv;
  afterAll(() => srv.stop());
  return srv;
}

const noWait = async () => {};

/** A desktop session saved in `dir`, with its account. */
export async function signedInWith(
  srv: Srv,
  dir: string,
  username = "alex",
): Promise<[session.Session, Account]> {
  const account = srv.createAccount(username);
  const p = await session.begin(srv.url, "studio");
  if (p.verificationUrl === "") throw new Error("no verification URL");
  srv.approve(p.userCode, account.id);
  return [await p.complete(dir, noWait), account];
}

export const signedIn = async (srv: Srv, dir: string, username?: string) =>
  (await signedInWith(srv, dir, username))[0];

/** A new account `name`, signed in as a CLI device: its client, account and token. */
export async function cliToken(srv: Srv, name: string): Promise<[Client, Account, string]> {
  const acc = srv.createAccount(name);
  const c = new Client(srv.url);
  const start = await login.startLogin(c, "laptop", "cli");
  srv.approve(start.user_code, acc.id);
  const l = await login.finishLogin(c, start, noWait);
  return [c.withToken(l.token), acc, l.token];
}

/** The id of project `name` made by `c`. */
async function project(c: Client, name: string): Promise<string> {
  const p = (await admin.createProject(c, name)) as { id: string };
  return p.id;
}

/**
 * Project `shop` owned by olga (a CLI), with a desktop user (saved in `dir`)
 * and bob as plain members: the desktop session, olga with her token, bob, the
 * project id.
 */
export async function shopOfOlga(
  srv: Srv,
  dir: string,
  username?: string,
): Promise<[session.Session, [Client, string], Client, string]> {
  const [olga, , token] = await cliToken(srv, "olga");
  const pid = await project(olga, "shop");
  const [s, account] = await signedInWith(srv, dir, username);
  srv.addProjectMember(pid, account, "member");
  const [bob, acc] = await cliToken(srv, "bob");
  srv.addProjectMember(pid, acc, "member");
  return [s, [olga, token], bob, pid];
}

/** alex (desktop, saved in `dir`) owns project `shop`; bob (CLI) is in it. */
export async function shop(srv: Srv, dir: string): Promise<[session.Session, Client, string]> {
  const s = await signedIn(srv, dir);
  const pid = await project(session.clientOf(s), "shop");
  const [bob, acc] = await cliToken(srv, "bob");
  srv.addProjectMember(pid, acc, "member");
  return [s, bob, pid];
}

/** How many messages of `project` have `body`. */
export function count(srv: Srv, projectId: string, body: string): number {
  const db = getProjectDb(srv.state.projects, projectId);
  return read(db, (c) =>
    c.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM messages WHERE body=?1").get(body),
  )?.n as number;
}
