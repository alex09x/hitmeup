/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The GitHub link of an existing binding, the project's landing mode, and the
// mode a person chooses when accepting a Ticket (no Rust counterpart).

import { expect, test } from "bun:test";
import { GITHUB_LINK_ERROR } from "@hitmeup/proto";
import {
  queueEffectiveLanding,
  queueOwnLanding,
} from "@hitmeup/store/src/project/queue-landing.ts";
import { getProjectDb } from "../src/projects.ts";
import { get, post, send, ticket } from "./board.ts";
import { intent, observed, queueDevice, step, take } from "./queue.ts";
import { allowed, claim, end, ready, runner } from "./runs.ts";
import { expectError } from "./support.ts";
import { type Json, ok, team } from "./team.ts";

const LINK = "/repos/web/link";
const FOLDER = "/srv/a/workspace/shop";

const repoWeb = async (t: Awaited<ReturnType<typeof team>>, who = t.alex) =>
  ((await get(t, who, "/repos")).items as Json[]).find((r) => r.name === "web") as Json;

test("an existing binding switches to a GitHub link with a folder, keeping its Tickets", async () => {
  const t = await team();
  await ready(t);
  const before = await repoWeb(t);
  // A binding with no link shows the shape it always had.
  expect(Object.keys(before).sort()).toEqual(["author", "base", "name", "set_at", "url"]);
  const tickets = (await get(t, t.alex, "/requests/site")).tickets;

  const saved = await ok(
    send(t, "PUT", t.alex, LINK, { github: "https://github.com/Acme/Shop.git", folder: FOLDER }),
  );
  expect(saved).toMatchObject({
    name: "web",
    url: before.url,
    base: before.base,
    github: "https://github.com/acme/shop",
    folder: FOLDER,
    landing: "direct",
  });
  const after = await repoWeb(t);
  expect(after).toMatchObject({ url: before.url, set_at: before.set_at, github: saved.github });
  expect(after.folder).toBe(FOLDER);
  expect((await get(t, t.alex, "/requests/site")).tickets).toEqual(tickets);
  expect((await get(t, t.alex, "/requests/site/tickets/1")).state).toBe("ready");
  // An ordinary member reads the link and the mode, not the folder of a machine.
  const seen = await repoWeb(t, t.bob);
  expect(seen).toMatchObject({ github: saved.github, landing: "direct" });
  expect(seen.folder).toBeUndefined();

  // A field left out stays; null clears the link.
  expect(await ok(send(t, "PUT", t.alex, LINK, { landing: "pr_green" }))).toMatchObject({
    github: saved.github,
    folder: FOLDER,
    landing: "pr_green",
  });
  const cleared = await ok(send(t, "PUT", t.alex, LINK, { github: null, folder: null }));
  expect([cleared.github, cleared.folder, cleared.landing]).toEqual([null, null, "pr_green"]);
  const bad = await expectError(
    await send(t, "PUT", t.alex, LINK, { github: "https://gitlab.com/a/b" }),
    400,
    "request.invalid",
  );
  expect(String(bad.error.message)).toContain(GITHUB_LINK_ERROR);
  expect(String(bad.error.message)).toContain("`github`");
  expect(String(bad.error.message)).not.toContain("deserialize");
  // owner/name is saved as the canonical https link.
  expect(await ok(send(t, "PUT", t.alex, LINK, { github: "Acme/Shop.git/" }))).toMatchObject({
    github: "https://github.com/acme/shop",
  });
  await expectError(
    await send(t, "PUT", t.alex, "/repos/nope/link", { landing: "branch" }),
    404,
    "address.not_found",
  );
});

test("the landing mode changes at any time by an admin; others are refused", async () => {
  const t = await team();
  await ready(t);
  for (const mode of ["pr_green", "pr_person", "branch", "direct"]) {
    const r = await ok(send(t, "PUT", t.alex, LINK, { landing: mode }));
    expect(r.landing).toBe(mode);
    expect((await repoWeb(t)).landing ?? "direct").toBe(mode);
  }
  await ok(send(t, "PUT", t.alex, LINK, { landing: "branch" }));
  // bob is a member (a developer), not an admin: the existing missing-rights error.
  await expectError(
    await send(t, "PUT", t.bob, LINK, { landing: "direct" }),
    403,
    "scope.forbidden",
  );
  expect((await repoWeb(t)).landing).toBe("branch");
  // A mode that does not exist, and a field that does not exist.
  await expectError(
    await send(t, "PUT", t.alex, LINK, { landing: "squash" }),
    400,
    "request.invalid",
  );
  await expectError(await send(t, "PUT", t.alex, LINK, { nope: 1 }), 400, "request.invalid");
});

test("accepting a Ticket with a landing mode stores it on its queue entry; without one the project's mode applies", async () => {
  const t = await team();
  const list = allowed(await ready(t));
  const [b] = await runner(t, "builder", 1);
  await ok(send(t, "PUT", t.alex, LINK, { landing: "pr_green" }));
  const accept = async (n: number, extra: Json) => {
    const h = await ok(claim(t, b, `build-${n}`, list));
    await ok(end(t, b, h.run as Json, `end-${n}`, 0));
    const rev = (await get(t, t.alex, `/requests/site/tickets/${n}`)).rev;
    return post(t, t.alex, `/requests/site/tickets/${n}/move`, {
      to: "accepted",
      if_rev: rev,
      ...extra,
    });
  };
  await ok(accept(1, { landing: "branch" }));
  // Made in a building Request with no blocker: Ready at once.
  await ticket(t, { title: "Second change", criteria: ["it opens"], profile: "web" });
  await ok(accept(2, {}));
  const lander = await queueDevice(t, "lander", 2);
  const db = getProjectDb(t.srv.state.projects, t.pid);
  const first = (await ok(take(t, lander, "one"))).entry as Json;
  // The Queue lands one at a time: entry 1 lands, then entry 2 is taken.
  await ok(step(t, lander, first, "intent", intent("a", "b", 0)));
  await ok(step(t, lander, first, "observed", observed("b", true)));
  const second = (await ok(take(t, lander, "two"))).entry as Json;
  expect([first.name, second.name]).toEqual(["site#1", "site#2"]);
  expect(queueOwnLanding(db, Number(first.id))).toBe("branch");
  expect(queueEffectiveLanding(db, Number(first.id))).toBe("branch");
  expect(queueOwnLanding(db, Number(second.id))).toBeNull();
  expect(queueEffectiveLanding(db, Number(second.id))).toBe("pr_green");
  // The project's mode changes later: an entry with its own choice keeps it.
  await ok(send(t, "PUT", t.alex, LINK, { landing: "pr_person" }));
  expect(queueEffectiveLanding(db, Number(first.id))).toBe("branch");
  expect(queueEffectiveLanding(db, Number(second.id))).toBe("pr_person");
});

test("a landing mode is refused on any move but acceptance, and a bad one is invalid", async () => {
  const t = await team();
  await ready(t);
  const path = "/requests/site/tickets/1";
  const rev = (await get(t, t.alex, path)).rev;
  await expectError(
    await post(t, t.alex, `${path}/move`, { to: "cancelled", if_rev: rev, landing: "branch" }),
    400,
    "request.invalid",
  );
  await expectError(
    await post(t, t.alex, `${path}/move`, { to: "accepted", if_rev: rev, landing: "squash" }),
    400,
    "request.invalid",
  );
  expect((await get(t, t.alex, path)).state).toBe("ready");
});
