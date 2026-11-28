/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The digest at a collection's close follows the full read rule for its
// asker (hitmeup-server tests/collections_access.rs): an agent whose owner
// left, a member made sponsor, a from_join member who joined again after
// asking. None of them gets a wake.

import { expect, test } from "bun:test";
import { collection } from "@hitmeup/store/src/project/collections.ts";
import { delivery } from "@hitmeup/store/src/project/deliveries.ts";
import { principalByName } from "@hitmeup/store/src/project/principals.ts";
import { getProjectDb } from "../src/projects.ts";
import { closeDue } from "../src/routes/collections.ts";
import { agent, token as agentToken } from "./agent.ts";
import { call, type Json, ok, type Team, team } from "./team.ts";

const MIN = 60_000;

const close = (t: Team) =>
  closeDue(t.srv.db, t.srv.state.projects, t.srv.state.hub, t.srv.clock.nowMs(), 1000);

/** `who` asks in `chat`, collecting for two minutes: the question's id. */
async function ask(t: Team, who: string, chat: string, body: string): Promise<string> {
  const v = await t.sent(who, { chat, body, collect: "2m" });
  expect(typeof (v.collect as Json).closes_at).toBe("string");
  return String((v.message as Json).id);
}

/** After the close of `q`: the digest's delivery to `name` is retired, and no digest is work in that inbox. */
async function noDigestWake(t: Team, q: string, name: string, token: string) {
  t.srv.clock.advance(2 * MIN + 1);
  expect(close(t)).toBe(1);
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const digest = collection(db, q)?.digest_id ?? "";
  const who = principalByName(db, name)?.id ?? "";
  expect(delivery(db, digest, who)?.retired).toBe("access_revoked");
  const inbox = await t.inbox(token, "");
  expect(
    inbox.filter((d) => d.reason === "digest").every((d) => d.retired === "access_revoked"),
  ).toBe(true);
}

test("an agent whose owner left gets no digest", async () => {
  const t = await team();
  const builder = await agentToken(t.srv, await agent(t, t.bob, "builder", 1));
  await t.join("ops", "builder", "member");
  const q = await ask(t, builder, "#ops", "@carol is 812 green?");
  // The agent keeps its own seat; its owner's is gone.
  await t.leave("ops", "bob");
  await noDigestWake(t, q, "builder", builder);
});

test("a member made sponsor gets no digest", async () => {
  const t = await team();
  const q = await ask(t, t.carol, "#ops", "@bob is 812 green?");
  await t.join("ops", "carol", "sponsor");
  await noDigestWake(t, q, "carol", t.carol);
});

test("a from_join rejoin after asking gets no digest", async () => {
  const t = await team();
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/groups", t.alex, {
      name: "fj",
      history: "from_join",
      members: ["@bob", "@carol"],
    }),
  );
  const q = await ask(t, t.carol, "#fj", "@bob is 812 green?");
  // Joined again: the question is now before her seat.
  await t.leave("fj", "carol");
  await t.join("fj", "carol", "member");
  await noDigestWake(t, q, "carol", t.carol);
});

test("an asker who can read gets the digest", async () => {
  const t = await team();
  await ask(t, t.carol, "#ops", "@bob is 812 green?");
  t.srv.clock.advance(2 * MIN + 1);
  expect(close(t)).toBe(1);
  const digest = (await t.inbox(t.carol, "")).filter((d) => d.reason === "digest");
  expect(digest.map((d) => [d.attention, d.retired ?? null])).toEqual([["wake", null]]);
});
