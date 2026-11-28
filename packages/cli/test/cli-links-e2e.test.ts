/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu link` (crates/hmu/tests/cli_links.rs): two people, each on their own
// server, link their projects with a code, see it on both sides, and one
// revokes it; seats across a link are delegated, approved and post.

import { expect, setDefaultTimeout, test } from "bun:test";
import { EXIT_OK } from "../src/index.ts";
import type { Harness } from "./harness.ts";
import { linkedPair, ok, until } from "./linked-support.ts";

// Process tests run real commands and servers: more than the default 5 s.
setDefaultTimeout(60_000);

async function ownersOfShop(): Promise<[Harness, Harness]> {
  const pair = await linkedPair();
  for (const h of pair) {
    expect(await h.login()).toBe(EXIT_OK);
    await ok(h, ["project", "new", "shop"]);
  }
  return pair;
}

/** A link code sharing #review, from acme. */
async function code(acme: Harness): Promise<string> {
  await ok(acme, ["-p", "shop", "group", "new", "review"]);
  const out = await ok(acme, ["-p", "shop", "link", "invite", "--share", "#review"]);
  const c = out.split("\n").find((l) => l.startsWith("hmu-link:"));
  if (c === undefined) throw new Error(out);
  return c;
}

test("two servers link with a code and revoke", async () => {
  const [acme, home] = await ownersOfShop();
  const c = await code(acme);
  // Both projects are called shop: here the link's alias is shop-2.
  const out = await ok(home, ["-p", "shop", "link", "accept", c]);
  expect(out.startsWith("linked: shop-2 (shop)  active")).toBe(true);
  expect(out).toContain("in: #review");
  const ls = await ok(acme, ["-p", "shop", "link", "ls"]);
  expect(ls).toContain("active");
  expect(ls).toContain("shares out: #review");
  // A code works once.
  expect(await home.run(["-p", "shop", "link", "accept", c])).not.toBe(EXIT_OK);
  home.err.take();
  expect(await ok(home, ["-p", "shop", "link", "revoke", "shop-2"])).toContain("they were told");
  expect(await ok(acme, ["-p", "shop", "link", "ls"])).toContain("revoked");
  expect(await ok(home, ["-p", "shop", "--json", "link", "ls"])).toContain('"revoked"');
});

test("seats across a link are delegated, approved and post", async () => {
  const [acme, home] = await ownersOfShop();
  await ok(home, ["-p", "shop", "link", "accept", await code(acme)]);
  // Before any seat: refused, with what is missing.
  await until("the shared copy reaches home", async () => {
    const c = await home.run(["-p", "shop", "chat", "#shop-2-review"]);
    home.err.take();
    home.out.take();
    return c === EXIT_OK;
  });
  const out = await ok(acme, [
    "-p",
    "shop",
    "link",
    "seats",
    "shop-2",
    "#review",
    "--max",
    "1",
    "--approve-each",
  ]);
  expect(out).toContain("up to 1");
  expect(out).toContain("link waiting");
  await ok(home, ["-p", "shop", "group", "add", "#shop-2-review", "@alex"]);
  await until("alex's seat waits at acme", async () =>
    (await ok(acme, ["-p", "shop", "link", "waiting", "shop-2", "#review"])).includes("alex"),
  );
  // A name nobody seated is told, never approved.
  expect(await acme.run(["-p", "shop", "link", "approve", "shop-2", "#review", "bob"])).not.toBe(
    EXIT_OK,
  );
  expect(acme.err.take()).toContain("no seat of bob waits");
  const ap = await ok(acme, ["-p", "shop", "link", "approve", "shop-2", "#review", "@alex"]);
  expect(ap.startsWith("approved: alex")).toBe(true);
  expect(await ok(acme, ["-p", "shop", "link", "waiting", "shop-2", "#review"])).toContain(
    "no seats wait",
  );
  await until("home's post is accepted in acme's #review", async () => {
    const c = await home.run(["-p", "shop", "send", "#shop-2-review", "seated hello"]);
    home.err.take();
    home.out.take();
    return (
      c === EXIT_OK && (await ok(acme, ["-p", "shop", "chat", "#review"])).includes("seated hello")
    );
  });
}, 60_000);
