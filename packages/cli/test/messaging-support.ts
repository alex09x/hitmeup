/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Steps the messaging process tests share (hitmeup-server's
// crates/hmu/tests/cli_messages.rs `shop` and friends): a signed-in alex
// owning project `shop`, members added directly in the store, and the JSON
// a `--json` command printed.

import { expect } from "bun:test";
import { ulid } from "@hitmeup/proto";
import { getProjectDb } from "@hitmeup/server/src/projects.ts";
import { insertPrincipal } from "@hitmeup/store/src/project/principals.ts";
import { accountByUsername } from "@hitmeup/store/src/server/accounts.ts";
import { addMembership, project } from "@hitmeup/store/src/server/projects.ts";
import * as creds from "../src/creds.ts";
import { EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";

export type Json = Record<string, unknown>;

/** The id of project `name`. */
export function projectId(h: Harness, name: string): string {
  const p = project(h.srv.db, name);
  if (p === null) throw new Error(`no project ${name}`);
  return p.id;
}

/** Add account `username` to project `projectId` as a member with `role`. */
export function addMember(h: Harness, projectId: string, username: string, role = "member"): void {
  const acc = accountByUsername(h.srv.db, username);
  if (acc === null) throw new Error(`no account ${username}`);
  const id = ulid();
  insertPrincipal(getProjectDb(h.srv.state.projects, projectId), {
    id,
    name: acc.username,
    kind: "human",
    account_id: acc.id,
    role,
    audit: false,
    about: null,
    created_at: h.clock.nowMs(),
    paused_at: null,
    removed_at: null,
    roles: [],
  });
  addMembership(h.srv.db, { account_id: acc.id, project_id: projectId, principal_id: id });
}

/** alex (logged in with `hmu login`) owns project `shop`; bob is a member with his own token. */
export async function shop(): Promise<[Harness, string]> {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  h.out.take();
  const token = creds.load(h.configDir())?.token ?? "";
  const r = await fetch(`${h.srv.url}/v1/projects`, {
    method: "POST",
    headers: {
      "Hmu-Version": "1",
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ name: "shop" }),
  });
  const p = (await r.json()) as Json;
  const bob = await h.tokenFor("bob");
  addMember(h, String(p.id), "bob");
  return [h, bob];
}

/** The JSON the last command printed. */
export const jsonOut = (h: Harness) => JSON.parse(h.out.take().trim()) as Json;

/** `hmu args…` that must succeed (as `token` if given): its output. */
export async function okRun(h: Harness, args: string[], token?: string): Promise<string> {
  const code = token === undefined ? await h.run(args) : await h.runAs(token, args);
  if (code !== EXIT_OK) throw new Error(`hmu ${args.join(" ")}: exit ${code}: ${h.err.take()}`);
  return h.out.take();
}
