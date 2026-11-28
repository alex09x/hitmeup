/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Remote members in a shared group, end to end (hitmeup-server
// tests/remote_seats.rs): the owner delegates seats; the replica sends its
// seat list (members, names, roles); the owner addresses them by its
// directory (`@home/bob`, `%developer`) and freezes them as targets; the
// replica wakes exactly them. Without a delegation no seat is taken.

import { expect, test } from "bun:test";
import { delivery } from "@hitmeup/store/src/project/deliveries.ts";
import { groupEvents } from "@hitmeup/store/src/project/group-log.ts";
import { groupByName } from "@hitmeup/store/src/project/groups.ts";
import { message } from "@hitmeup/store/src/project/message-reads.ts";
import { principalByName } from "@hitmeup/store/src/project/principals.ts";
import { remoteAudience } from "@hitmeup/store/src/project/seat-reads.ts";
import { fedPass } from "../src/fed/pass.ts";
import { getProjectDb } from "../src/projects.ts";
import { accept, fedTeam, invite } from "./fed-support.ts";
import { call, type Json, ok } from "./team.ts";

test("the owner wakes seated remote members by its directory", async () => {
  const a = await fedTeam(); // "shop", owns #ops
  const b = await fedTeam("home");
  await ok(accept(b, { code: await invite(a, a.alex, { share: ["#ops"] }) }));
  const adb = getProjectDb(a.srv.state.projects, a.pid);
  const bdb = getProjectDb(b.srv.state.projects, b.pid);
  const ops = groupByName(adb, "ops")?.id ?? "";
  const pass = async () => {
    await fedPass(b.srv.state);
    await fedPass(a.srv.state);
  };
  // B seats bob in its replica; without A's delegation nothing is taken.
  await b.join("shop-ops", "bob", "member");
  await pass();
  expect(remoteAudience(adb, ops)).toEqual([]);
  // A's admin delegates: B's list is taken (alex, bob of home).
  const path = "/v1/projects/shop/links/home/seats";
  expect((await call(a.srv, "POST", path, a.bob, { group: "#ops", max_seats: 5 })).status).toBe(
    403,
  );
  await ok(call(a.srv, "POST", path, a.alex, { group: "#ops", max_seats: 5 }));
  // B learns of the delegation from its next page, then sends its list.
  for (let i = 0; i < 3 && remoteAudience(adb, ops).length < 2; i++) await pass();
  const dir = remoteAudience(adb, ops);
  expect(dir.length).toBe(2);
  const rbob = dir.find((m) => m.name === "bob");
  if (rbob === undefined) throw new Error("bob of home");
  expect([rbob.alias, rbob.roles]).toEqual(["home", ["developer"]]);

  // A mentions home's bob: frozen as a wake target of B's project.
  const m = String(
    ((await a.sent(a.alex, { chat: "#ops", body: "@home/bob please deploy" })).message as Json).id,
  );
  const entry = groupEvents(adb, ops, 0, 10).at(-1);
  const v = JSON.parse(entry?.body ?? "{}") as { targets: Json[] };
  const bbob = principalByName(bdb, "bob")?.id;
  const balex = principalByName(bdb, "alex")?.id;
  const target = (pid: string | undefined) =>
    v.targets.find(
      (t) =>
        (t.principal as Json).project_id === b.pid && (t.principal as Json).principal_id === pid,
    );
  expect(target(bbob)?.reason).toBe("mentioned");
  expect(target(balex)?.attention).toBe("passive");
  // No local delivery at A for a remote member.
  expect(delivery(adb, m, rbob.principal_id)).toBeNull();
  // B's copy wakes exactly its bob.
  await fedPass(b.srv.state);
  expect(message(bdb, m)).not.toBeNull();
  const d = delivery(bdb, m, bbob ?? "");
  expect([d?.attention, d?.reason]).toEqual(["wake", "mentioned"]);
  expect(delivery(bdb, m, balex ?? "")?.attention).toBe("passive");
  // A role mention reaches remote developers by the directory's roles.
  const m2 = String(
    ((await a.sent(a.alex, { chat: "#ops", body: "%developer the build is red" })).message as Json)
      .id,
  );
  await fedPass(b.srv.state);
  const d2 = delivery(bdb, m2, bbob ?? "");
  expect([d2?.attention, d2?.reason]).toEqual(["wake", "role"]);
  a.srv.stop();
  b.srv.stop();
});
