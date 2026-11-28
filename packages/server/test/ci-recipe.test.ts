/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The CI recipe (.github/workflows/ci.yml, "Tell #ci"; hitmeup-server
// tests/ci_recipe.rs): a `ci` service with a token scoped to post in #ci
// sends the failure; the developers in #ci are woken; the token posts
// nowhere else, and the workflow sends it only to an origin.

import { expect, test } from "bun:test";
import { join } from "node:path";
import { create } from "./agent.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, team } from "./team.ts";

test("a CI failure lands in #ci and wakes the developers", async () => {
  const t = await team();
  await ok(
    call(t.srv, "POST", "/v1/projects/shop/groups", t.alex, {
      name: "ci",
      members: ["@bob", "@carol"],
    }),
  );
  await ok(create(t, t.alex, { name: "ci", kind: "service" }));
  await t.join("ci", "ci", "member");
  const made = await ok(
    call(t.srv, "POST", "/v1/projects/shop/agents/ci/service-tokens", t.alex, {
      scope: ["post:#ci"],
    }),
  );
  const tok = String(made.token);
  // Exactly what the workflow step sends (a %developer mention wakes;
  // `urgent` would need the urgent capability: refused).
  const body = {
    chat: "#ci",
    body: "%developer CI failed on main (ubuntu-22.04): https://ci/run/1",
  };
  await expectError(
    await call(t.srv, "POST", "/v1/projects/shop/messages", tok, { ...body, priority: "urgent" }),
    403,
    "scope.forbidden",
  );
  const v = await ok(call(t.srv, "POST", "/v1/projects/shop/messages", tok, body));
  const woken = (v.notified as Json[]).map((n) => n.name).filter((n) => typeof n === "string");
  expect(woken).toEqual(["bob"]);
  const inbox = await t.inbox(t.bob, "");
  expect(inbox.some((d) => String((d.message as Json).body).includes("CI failed"))).toBe(true);
  // The token posts nowhere else (another group is not even visible).
  await expectError(
    await call(t.srv, "POST", "/v1/projects/shop/messages", tok, { chat: "#ops", body: "x" }),
    404,
    "address.not_found",
  );
});

test("the CI token goes only to an origin", () => {
  const script = join(import.meta.dir, "../../../deploy/ci/hmu-origin.sh");
  const check = (url: string) => {
    const r = Bun.spawnSync(["sh", script, url], { stderr: "ignore" });
    return r.exitCode === 0 ? r.stdout.toString().trim() : null;
  };
  const good: [string, string][] = [
    ["https://hub.acme.dev", "https://hub.acme.dev"],
    ["https://hub.acme.dev:8443/", "https://hub.acme.dev:8443"],
    ["http://localhost:8443", "http://localhost:8443"],
    ["http://127.0.0.1:80", "http://127.0.0.1:80"],
    ["http://[::1]:9", "http://[::1]:9"],
  ];
  for (const [url, origin] of good) {
    expect([url, check(url)]).toEqual([url, origin]);
  }
  for (const url of [
    "http://localhost:80@evil.example",
    "http://127.0.0.1:80@evil.example",
    "https://u:p@hub.acme.dev",
    "https://hub.acme.dev/v1",
    "https://hub.acme.dev?x=1",
    "https://hub.acme.dev#x",
    "http://hub.acme.dev",
    "http://localhost.evil.example",
    "https://hub.acme.dev\nhttp://evil",
    "https://hub acme.dev",
    "",
  ]) {
    expect([url, check(url)]).toEqual([url, null]);
  }
});
