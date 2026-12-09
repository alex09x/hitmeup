/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu request approve` and `hmu request reject` against a real server
// (no Rust counterpart): a Request of an external issue author waits; the
// owner settles it, a plain member and a Request that is not waiting are
// refused with the server's code, and an old revision changes nothing.

import { expect, setDefaultTimeout, test } from "bun:test";
import { accountByUsername } from "@hitmeup/store/src/server/accounts.ts";
import { creds, EXIT_ERROR, EXIT_OK } from "../src/index.ts";
import { Harness } from "./harness.ts";
import { ok } from "./hosting.ts";

setDefaultTimeout(60_000);

type Json = Record<string, unknown>;
const S = ["-p", "shop"];

/** alex owns project shop (group #dev with bob, a plain member); repository web has intake on. */
async function shop(): Promise<[Harness, string]> {
  const h = await Harness.start();
  expect(await h.login()).toBe(EXIT_OK);
  h.out.take();
  const web = async (method: string, path: string, body: Json): Promise<Json> => {
    const r = await fetch(`${h.srv.url}/v1/projects${path}`, {
      method,
      headers: {
        "Hmu-Version": "1",
        "Content-Type": "application/json",
        Authorization: `Bearer ${creds.load(h.configDir())?.token}`,
      },
      body: JSON.stringify(body),
    });
    expect(r.status).toBeLessThan(300);
    return (await r.json()) as Json;
  };
  const p = await web("POST", "", { name: "shop" });
  const bob = await h.tokenFor("bob");
  const acc = accountByUsername(h.srv.db, "bob");
  if (acc === null) throw new Error("no bob");
  h.srv.addProjectMember(String(p.id), acc, "member");
  await ok(h, [...S, "group", "new", "dev", "--members", "bob"]);
  const repo = { url: "/srv/git/web.git", base: "main" };
  await web("PUT", "/shop/repos/web", {
    ...repo,
    author: { name: "Test Owner", email: "owner@example.org" },
  });
  await web("PUT", "/shop/repos/web/link", {
    github: "https://github.com/Acme/Shop",
    issues_intake: true,
  });
  return [h, bob];
}

/** An issue by `author` handed in as a Request; its whole view. */
async function issue(h: Harness, n: number, author: string): Promise<Json> {
  const r = await fetch(`${h.srv.url}/v1/projects/shop/repos/web/issues`, {
    method: "POST",
    headers: {
      "Hmu-Version": "1",
      "Content-Type": "application/json",
      Authorization: `Bearer ${creds.load(h.configDir())?.token}`,
    },
    body: JSON.stringify({
      chat: "#dev",
      number: n,
      title: `Issue ${n}`,
      text: "It is broken.",
      url: `https://github.com/acme/shop/issues/${n}`,
      author,
    }),
  });
  expect(r.status).toBe(201);
  return (await r.json()) as Json;
}

const show = async (h: Harness, code: string) =>
  JSON.parse(await ok(h, ["--json", ...S, "request", "show", code])) as Json;

test("the owner approves one waiting Request and rejects another", async () => {
  const [h] = await shop();
  const a = await issue(h, 1, "mallory");
  const b = await issue(h, 2, "mallory");
  expect(a.approval).toBe("pending");
  expect(await ok(h, [...S, "request", "approve", String(a.code)])).toContain(
    `${String(a.code)} is in Inbox`,
  );
  expect((await show(h, String(a.code))).approval).toBe("approved");
  const out = await ok(h, [...S, "request", "reject", String(b.code), "--note", "spam"]);
  expect(out).toContain(`${String(b.code)} is in Cancelled`);
  expect((await show(h, String(b.code))).approval).toBe("rejected");
  // Not waiting any more: the server's code, a non-zero exit.
  for (const [verb, c] of [
    ["approve", a.code],
    ["reject", b.code],
    ["approve", b.code],
  ] as const) {
    expect(await h.run([...S, "request", verb, String(c)])).toBe(EXIT_ERROR);
    expect(h.err.take()).toContain("work.move_refused");
  }
});

test("--if-rev is checked, and a plain member is refused", async () => {
  const [h, bob] = await shop();
  const a = await issue(h, 3, "mallory");
  const code = String(a.code);
  for (const verb of ["approve", "reject"]) {
    const stale = String(Number(a.rev) + 5);
    expect(await h.run([...S, "request", verb, code, "--if-rev", stale])).toBe(EXIT_ERROR);
    expect(h.err.take()).toContain("work.stale");
  }
  expect(await h.runAs(bob, [...S, "request", "approve", code])).toBe(EXIT_ERROR);
  expect(h.err.take()).toContain("scope.forbidden");
  expect((await show(h, code)).approval).toBe("pending");
  const done = await ok(h, [...S, "request", "approve", code, "--if-rev", String(a.rev)]);
  expect(done).toContain(`${code} is in Inbox`);
});
