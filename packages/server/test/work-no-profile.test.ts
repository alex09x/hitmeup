/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A Ticket in Ready with no usable check profile (none, or a name no profile
// has) waits in `GET .../waiting` with `waits: no check profile` and the edit
// command, and its board card says so. Another reason comes first. The stored
// `waits` is not changed by the views.

import { expect, test } from "bun:test";
import { read, write } from "@hitmeup/store/src/conn.ts";
import { getProjectDb } from "../src/projects.ts";
import { building, get, send, site, ticket } from "./board.ts";
import { webProfile } from "./runs.ts";
import { type Json, team } from "./team.ts";

/** `site` in Building with Ticket site#1 (profile `web`), which a new Ticket has in Ready. */
async function ready(t: Awaited<ReturnType<typeof team>>) {
  await site(t);
  await building(t);
  await webProfile(t);
  await ticket(t, { title: "Write the page", criteria: ["it opens"], profile: "web" });
}

const REASON = "waits: no check profile";
const PATH = "/requests/site/tickets/1";

async function profile(t: Awaited<ReturnType<typeof team>>, value: string) {
  const rev = (await get(t, t.alex, PATH)).rev;
  const res = await send(t, "PATCH", t.alex, PATH, { if_rev: rev, profile: value });
  expect(res.status).toBe(200);
}

const items = async (t: Awaited<ReturnType<typeof team>>) =>
  ((await get(t, t.alex, "/waiting")).items as Json[]).filter((i) => i.name === "site#1");

const card = async (t: Awaited<ReturnType<typeof team>>) => {
  const board = await get(t, t.alex, "/board");
  const req = (board.requests as Json[]).find((r) => r.code === "site") as Json;
  return (req.tickets as Json[])[0] as Json;
};

test("a Ready Ticket with no profile, or an unknown one, waits with the edit command", async () => {
  for (const value of ["", "ghost"]) {
    const t = await team();
    await ready(t);
    await profile(t, value);
    const [w, ...rest] = await items(t);
    expect(rest).toEqual([]);
    expect(String(w?.why)).toContain(REASON);
    expect(w?.do).toEqual([
      "hmu -p shop ticket show site#1",
      "hmu -p shop ticket edit site#1 --profile web",
    ]);
    const c = await card(t);
    expect(c.no_profile).toBe(true);
    expect(c.no_profile_do).toBe("hmu -p shop ticket edit site#1 --profile web");
  }
});

test("a Ready Ticket whose profile exists is not listed for this reason", async () => {
  const t = await team();
  await ready(t);
  expect(await items(t)).toEqual([]);
  expect((await card(t)).no_profile).toBeUndefined();
});

test("another reason comes first, the no-profile item after it, and `waits` stays", async () => {
  const t = await team();
  await ready(t);
  await profile(t, "");
  const db = getProjectDb(t.srv.state.projects, t.pid);
  write(db, (c) => {
    c.run("UPDATE work_tickets SET waits='person'");
  });
  const stored = () => read(db, (c) => c.query("SELECT waits FROM work_tickets").all());
  const before = stored();
  const list = await items(t);
  expect(list).toHaveLength(2);
  expect(String(list[0]?.why)).not.toContain(REASON);
  expect(String(list[1]?.why)).toContain(REASON);
  expect(String(list[1]?.do)).toContain("ticket edit site#1 --profile web");
  expect((await card(t)).no_profile).toBe(true);
  expect(stored()).toEqual(before);
});

test("a pending cancellation does not hide the no-profile item", async () => {
  const t = await team();
  await ready(t);
  await profile(t, "");
  const db = getProjectDb(t.srv.state.projects, t.pid);
  write(db, (c) => {
    c.run("UPDATE work_requests SET cancel_pending=1");
  });
  const list = await items(t);
  expect(list).toHaveLength(1);
  expect(String(list[0]?.why)).toContain(REASON);
});
