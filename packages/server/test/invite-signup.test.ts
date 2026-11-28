/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A new person signs up from an invite with a passkey (the passkey cases of
// hitmeup-server tests/membership_rights.rs).

import { expect, test } from "bun:test";
import { accountByUsername, disableAccount } from "@hitmeup/store/src/server/accounts.ts";
import { type SoftKey, softKey } from "./authenticator.ts";
import {
  approveCli,
  type Browser,
  bget,
  bpost,
  browser,
  jsonOk,
  register,
  signIn,
} from "./passkey-support.ts";
import { expectError } from "./support.ts";
import { call, ok, type Team, team } from "./team.ts";

type Json = Record<string, unknown>;

/** A fresh invite to `shop` with `role`, made by `token`. */
const invite = async (t: Team, token: string, role: string) =>
  String((await ok(call(t.srv, "POST", "/v1/projects/shop/invites", token, { role }))).token);

/** Begin a sign-up for `username` in its own browser: the browser, the finish body and the key. */
async function begun(t: Team, tok: string, username: string): Promise<[Browser, Json, SoftKey]> {
  const b = browser();
  const key = softKey();
  const begin = await jsonOk(
    await bpost(t.srv, b, `/v1/invites/${tok}/passkey/begin`, { username }),
  );
  return [b, register(t.srv, key, begin), key];
}

const members = async (t: Team) =>
  JSON.stringify(await ok(t.get(t.alex, "/v1/projects/shop/members")));

test("a new person signs up from an invite", async () => {
  const t = await team();
  const tok = await invite(t, t.alex, "member");
  const beginPath = `/v1/invites/${tok}/passkey/begin`;
  // A taken username is refused before any passkey is made.
  const b = browser();
  await expectError(await bpost(t.srv, b, beginPath, { username: "bob" }), 409, "name.taken");
  const begin = await jsonOk(await bpost(t.srv, b, beginPath, { username: "erin" }));
  const done = await jsonOk(
    await bpost(t.srv, b, `/v1/invites/${tok}/passkey/finish`, register(t.srv, softKey(), begin)),
  );
  expect((done.account as Json).username).toBe("erin");
  expect((done.recovery_codes as string[]).length).toBe(10);
  const joined = done.joined as { project: Json; principal: Json };
  expect([joined.project.name, joined.principal.role]).toEqual(["shop", "member"]);
  expect(b.jar.has("hmu_session")).toBe(true);
  // The new person works from the CLI too.
  const cli = await approveCli(t.srv, b);
  if (!("token" in cli)) throw new Error(JSON.stringify(cli));
  await t.sent(cli.token, { chat: "dm:@alex", body: "hello, I'm new" });
  // The invite is spent: a second sign-up from it is refused at once.
  await expectError(
    await bpost(t.srv, browser(), beginPath, { username: "fay" }),
    410,
    "invite.used",
  );
});

test("one invite makes one account", async () => {
  const t = await team();
  const tok = await invite(t, t.alex, "member");
  const finish = `/v1/invites/${tok}/passkey/finish`;
  // Two people begin from the same invite; only the first to finish gets an account.
  const [b1, erin] = await begun(t, tok, "erin");
  const [b2, fay] = await begun(t, tok, "fay");
  await jsonOk(await bpost(t.srv, b1, finish, erin));
  await expectError(await bpost(t.srv, b2, finish, fay), 410, "invite.used");
  expect(accountByUsername(t.srv.db, "fay")).toBeNull();
  expect(b2.jar.has("hmu_session")).toBe(false);
  // The same ceremony finished twice: the second fails, the join stays.
  const r = await bpost(t.srv, b1, finish, erin);
  expect(r.status >= 400 && r.status < 500).toBe(true);
  expect(await members(t)).toContain('"erin"');
});

test("a sign-up whose account fails leaves the invite free", async () => {
  const t = await team();
  const tok = await invite(t, t.alex, "member");
  const finish = `/v1/invites/${tok}/passkey/finish`;
  const [b, hal] = await begun(t, tok, "hal");
  // Someone takes the username between begin and finish.
  t.srv.createAccount("hal");
  await expectError(await bpost(t.srv, b, finish, hal), 409, "name.taken");
  expect(await members(t)).not.toContain('"hal"');
  // The invite works for the next person.
  const [b2, ivy] = await begun(t, tok, "ivy");
  await jsonOk(await bpost(t.srv, b2, finish, ivy));
});

test("an invite revoked by its issuer's removal makes no account", async () => {
  const t = await team();
  await ok(call(t.srv, "PATCH", "/v1/projects/shop/members/carol", t.alex, { role: "admin" }));
  const tok = await invite(t, t.carol, "member");
  const [b, gil] = await begun(t, tok, "gil");
  await ok(call(t.srv, "DELETE", "/v1/projects/shop/members/carol", t.alex));
  await expectError(
    await bpost(t.srv, b, `/v1/invites/${tok}/passkey/finish`, gil),
    410,
    "invite.expired",
  );
  expect(accountByUsername(t.srv.db, "gil")).toBeNull();
});

test("a signed-out member signs in from the invite page and joins", async () => {
  const t = await team();
  // erin has an account (and a passkey) from an earlier invite.
  const tok = await invite(t, t.alex, "member");
  const [b, erin, key] = await begun(t, tok, "erin");
  await jsonOk(await bpost(t.srv, b, `/v1/invites/${tok}/passkey/finish`, erin));
  // An invite to another project, opened in a browser that isn't signed in.
  await ok(call(t.srv, "POST", "/v1/projects", t.alex, { name: "lab" }));
  const lab = String(
    (await ok(call(t.srv, "POST", "/v1/projects/lab/invites", t.alex, { role: "member" }))).token,
  );
  const page = `/invite/${lab}`;
  const b2 = browser();
  let html = await (await bget(t.srv, b2, page)).text();
  expect(html).toContain("/login?next=/invite/");
  expect(html).not.toContain("Join as");
  // Signed in, the page names the account, and joining works.
  expect((await signIn(t.srv, b2, key, "erin")).status).toBe(200);
  html = await (await bget(t.srv, b2, page)).text();
  expect(html).toContain("Signed in as <b>erin</b>");
  expect(html).toContain("Join as erin");
  const j = await jsonOk(await bpost(t.srv, b2, `/v1/invites/${lab}/accept`, {}));
  expect((j.project as Json).name).toBe("lab");
});

test("a disabled issuer's invites make no account", async () => {
  const t = await team();
  await ok(call(t.srv, "PATCH", "/v1/projects/shop/members/carol", t.alex, { role: "admin" }));
  const tok = await invite(t, t.carol, "member");
  const carol = accountByUsername(t.srv.db, "carol");
  if (carol === null) throw new Error("no carol");
  disableAccount(t.srv.db, carol.id, t.srv.clock.nowMs());
  const r = await bpost(t.srv, browser(), `/v1/invites/${tok}/passkey/begin`, { username: "fay" });
  await expectError(r, 410, "invite.expired");
});
