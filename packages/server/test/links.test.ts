/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Links between projects on two real servers (hitmeup-server tests/links.rs
// and the tests of fed/link_code.rs and fed/alias.rs): an admin's invite
// code, a signed accept that pins keys both ways, one use per code, admins
// only, revocation that tells the peer, unsigned calls refused, and aliases.

import { expect, test } from "bun:test";
import { publicOf } from "../src/ed25519.ts";
import { slug } from "../src/fed/alias.ts";
import { decode, encode, keysJson, parseKeys } from "../src/fed/link-code.ts";
import { accept, fedTeam, invite, inviteReq, listed, PEER_LINK, unsigned } from "./fed-support.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok } from "./team.ts";

test("an invite round-trips and garbage is refused", () => {
  const k = publicOf(new Uint8Array(32).fill(3));
  const c = {
    url: "https://hub.acme.dev",
    project: "01JPEER0000000000000000000",
    name: "acme",
    key_id: "01JPEER0000000000000000000.k",
    key: Buffer.from(k).toString("base64"),
    token: "t",
  };
  expect(decode(encode(c))).toEqual(c);
  expect(decode(`  ${encode(c)} `)).toEqual(c);
  for (const bad of [
    "",
    "hmu-link:",
    "hmu-link:!!",
    "https://x",
    encode(c).replace("hmu-link:", "x:"),
  ]) {
    expect([bad, decode(bad)]).toEqual([bad, null]);
  }
  expect(decode(encode({ ...c, url: "ftp://x" }))).toBeNull();
  // The project id becomes a path segment: canonical ids only.
  for (const project of ["P1", "../../v1/x", "01JPEER0000000000000000000?a=1"]) {
    expect(decode(encode({ ...c, project }))).toBeNull();
  }
  expect(decode(encode({ ...c, key: "AAAA" }))).toBeNull();
  const keys: [string, Uint8Array][] = [["P1.k", k]];
  expect(parseKeys(keysJson(keys))).toEqual(keys);
  expect(parseKeys([{ key_id: "x", public: "bad" }])).toEqual([]);
});

test("an alias base is a plain name", () => {
  expect(slug("Acme Inc.")).toBe("acme-inc");
  expect(slug("--x--")).toBe("x");
  expect(slug("a".repeat(80)).length).toBe(48);
  expect(slug("!!!")).toBe("");
});

test("two projects link once and revoke", async () => {
  const [a, b] = [await fedTeam(), await fedTeam()];
  // Admins only; shared groups must exist.
  await expectError(await inviteReq(a, a.bob, {}), 403, "scope.forbidden");
  await expectError(await inviteReq(a, a.alex, { share: ["#nope"] }), 404, "address.not_found");
  const inv = await ok(inviteReq(a, a.alex, { share: ["#ops"] }));
  const code = String(inv.code);
  expect(code.startsWith("hmu-link:")).toBe(true);
  expect((inv.share as Json[])[0]?.name).toBe("ops");
  // b accepts: a signed call to a, keys pinned both ways.
  const l = await ok(accept(b, { code }));
  expect([l.state, (l.peer as Json).project_id]).toEqual(["active", a.pid]);
  expect((l.share_in as Json[])[0]?.name).toBe("ops");
  const onA = await listed(a);
  expect(onA.length).toBe(1);
  expect((onA[0]?.peer as Json).project_id).toBe(b.pid);
  expect((onA[0]?.share_out as Json[])[0]?.name).toBe("ops");
  // One use: already linked here; a third project can't reuse the code.
  await expectError(await accept(b, { code }), 409, "name.taken");
  const c = await fedTeam();
  const e = await expectError(await accept(c, { code }), 400, "request.invalid");
  expect(String(e.error.message)).toContain("refused");
  expect(await listed(c)).toEqual([]);
  // b revokes; a is told (signed with the key a pinned).
  const path = `/v1/projects/shop/links/${a.pid}`;
  const r = await ok(call(b.srv, "DELETE", path, b.alex));
  expect([r.state, r.peer_told]).toEqual(["revoked", true]);
  expect((await listed(a))[0]?.state).toBe("revoked");
  await expectError(await call(b.srv, "DELETE", path, b.alex), 404, "address.not_found");
  for (const t of [a, b, c]) t.srv.stop();
});

test("federation calls must be signed and codes well formed", async () => {
  const [a, b] = [await fedTeam(), await fedTeam()];
  await expectError(await accept(b, { code: "hmu-link:garbage" }), 400, "request.invalid");
  // A code that names our own project.
  await expectError(await accept(b, { code: await invite(b, b.alex) }), 400, "request.invalid");
  // No keys to pin: refused before anything else. An unknown token: no work at all. A live token, unsigned: refused.
  const keys = keysJson([[`${b.pid}.k1`, publicOf(new Uint8Array(32).fill(9))]]);
  const from = { project_id: b.pid, url: "http://localhost:1", keys, link_id: PEER_LINK };
  let r = await unsigned(a, "links/accept", {
    token: "x",
    answer_key: "k",
    from: { ...from, keys: [] },
  });
  await expectError(r, 400, "request.invalid");
  r = await unsigned(a, "links/accept", { token: "x", answer_key: "k", from });
  await expectError(r, 404, "address.not_found");
  const live = decode(await invite(a, a.alex));
  if (live === null) throw new Error("no code");
  r = await unsigned(a, "links/accept", { token: live.token, answer_key: live.key_id, from });
  await expectError(r, 401, "auth.invalid");
  r = await unsigned(a, "links/revoke", { from: b.pid });
  expect(r.status).toBe(404);
  for (const t of [a, b]) t.srv.stop();
});

test("peers with one name get distinct aliases", async () => {
  const [a, b, c, d] = [await fedTeam(), await fedTeam(), await fedTeam(), await fedTeam()];
  // All are called "shop", as this project itself: the aliases differ, and none is this project's own name.
  const lb = await ok(accept(a, { code: await invite(b, b.alex) }));
  const lc = await ok(accept(a, { code: await invite(c, c.alex) }));
  expect([lb.alias, lc.alias]).toEqual(["shop-2", "shop-3"]);
  // At B, A's link got its alias too (the inviter's side).
  expect((await listed(b))[0]?.alias).toBe("shop-2");
  // A chosen alias must be free and valid; checked before anything is sent.
  const code = await invite(d, d.alex);
  for (const [alias, err, status] of [
    ["shop", "name.taken", 409],
    ["SHOP-2", "name.taken", 409],
    ["01JPEER0000000000000000000", "address.syntax", 400],
  ] as const) {
    await expectError(await accept(a, { code, alias }), status, err);
  }
  expect((await ok(accept(a, { code, alias: "dee" }))).alias).toBe("dee");
  // By alias, or by canonical id; never by the peer's display name.
  expect((await call(a.srv, "DELETE", "/v1/projects/shop/links/shop", a.alex)).status).toBe(404);
  await ok(call(a.srv, "DELETE", "/v1/projects/shop/links/shop-3", a.alex));
  await ok(call(a.srv, "DELETE", `/v1/projects/shop/links/${b.pid}`, a.alex));
  for (const t of [a, b, c, d]) t.srv.stop();
});
