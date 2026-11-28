/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Link handshakes under attack and failure (hitmeup-server
// tests/links_security.rs, links_retry.rs and links_egress.rs): DMs need
// both sides, only an answer signed with the code's key counts, a lost
// answer is retried into one link by the same peer only, peer URLs are
// origins and obey egress, an invite dies with its issuer's rights, and an
// old revoke can't end a new link.

import { expect, test } from "bun:test";
import { fedKeyCurrent } from "@hitmeup/store/src/project/fed-keys.ts";
import { links } from "@hitmeup/store/src/project/links.ts";
import { publicOf, signWith } from "../src/ed25519.ts";
import { decode, encode, keysJson } from "../src/fed/link-code.ts";
import { getProjectDb } from "../src/projects.ts";
import {
  accept,
  FAKE,
  fed,
  fedTeam,
  invite,
  linkOf,
  PEER,
  PEER_LINK,
  STRANGER,
} from "./fed-support.ts";
import { expectError } from "./support.ts";
import { call, type Json, ok, type Team } from "./team.ts";

const seed = (b: number) => new Uint8Array(32).fill(b);
const b64 = (k: Uint8Array) => Buffer.from(k).toString("base64");
const linksOf = (t: Team) => links(getProjectDb(t.srv.state.projects, t.pid));

/** A peer's accept body for `code`, from project `pid` with key `kid` of `s`. */
const acceptBody = (
  code: { token: string; key_id: string },
  pid: string,
  kid: string,
  s: Uint8Array,
) => ({
  token: code.token,
  answer_key: code.key_id,
  from: {
    project_id: pid,
    name: "home",
    url: "https://home.example",
    keys: keysJson([[kid, publicOf(s)]]),
    share: [],
    allow_dm: false,
    link_id: PEER_LINK,
  },
});

test("DMs flow only when both sides allow them", async () => {
  for (const [inviter, accepter] of [
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ]) {
    const [a, b] = [await fedTeam(), await fedTeam()];
    const code = await invite(a, a.alex, { allow_dm: inviter });
    await ok(accept(b, { code, allow_dm: accepter }));
    const both = inviter && accepter;
    expect([inviter, accepter, linkOf(a).allow_dm, linkOf(b).allow_dm]).toEqual([
      inviter,
      accepter,
      both,
      both,
    ]);
    a.srv.stop();
    b.srv.stop();
  }
});

test("an answer not signed with the code's key is refused", async () => {
  const b = await fedTeam();
  for (const signer of [null, seed(8)]) {
    const answer = JSON.stringify({
      project_id: FAKE,
      name: "acme",
      share: [],
      allow_dm: true,
      link_id: PEER_LINK,
    });
    const body =
      signer === null
        ? { project_id: FAKE, share: [], allow_dm: true }
        : { answer, key_id: `${FAKE}.k1`, signature: b64(signWith(signer, "anything")) };
    const fake = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(body) });
    const code = encode({
      url: `http://127.0.0.1:${fake.port}`,
      project: FAKE,
      name: "acme",
      key_id: `${FAKE}.k1`,
      key: b64(publicOf(seed(7))),
      token: "t",
    });
    const e = await expectError(await accept(b, { code }), 400, "request.invalid");
    expect(String(e.error.message)).toContain("not signed with the code's key");
    fake.stop(true);
  }
  expect(linksOf(b)).toEqual([]);
  b.srv.stop();
});

test("a lost answer can be retried by the same peer only", async () => {
  const a = await fedTeam();
  const code = decode(await invite(a, a.alex, { share: ["#ops"] }));
  if (code === null) throw new Error("no code");
  const kid = `${PEER}.k1`;
  const first = await ok(
    fed(a, "links/accept", acceptBody(code, PEER, kid, seed(3)), kid, seed(3)),
  );
  const again = await ok(
    fed(a, "links/accept", acceptBody(code, PEER, kid, seed(3)), kid, seed(3)),
  );
  const id = (r: Json) => (JSON.parse(String(r.answer)) as Json).link_id;
  expect(id(again)).toBe(id(first));
  expect(linksOf(a).length).toBe(1);
  expect(linkOf(a).peer_link_id).toBe(PEER_LINK);
  // The answer is signed with the code's key (checked by the accepter).
  expect(first.key_id).toBe(code.key_id);
  // A different peer with the spent code: nothing, not even a signature check.
  const skid = `${STRANGER}.k1`;
  const r = await fed(a, "links/accept", acceptBody(code, STRANGER, skid, seed(4)), skid, seed(4));
  expect(r.status).toBe(404);
  // The same peer and key id with ANOTHER key is refused; the real one still gets its link back.
  await expectError(
    await fed(a, "links/accept", acceptBody(code, PEER, kid, seed(6)), kid, seed(6)),
    401,
    "auth.invalid",
  );
  await ok(fed(a, "links/accept", acceptBody(code, PEER, kid, seed(3)), kid, seed(3)));
  a.srv.stop();
});

test("peer URLs must be origins", async () => {
  const [a, b] = [await fedTeam(), await fedTeam()];
  const good = decode(await invite(a, a.alex));
  if (good === null) throw new Error("no code");
  for (const url of ["http://evil.example", "https://u:p@a.example", "https://a.example/path"]) {
    await expectError(await accept(b, { code: encode({ ...good, url }) }), 400, "request.invalid");
  }
  const kid = `${PEER}.k1`;
  const body = {
    token: good.token,
    answer_key: good.key_id,
    from: {
      project_id: PEER,
      url: "http://evil.example",
      keys: keysJson([[kid, publicOf(seed(5))]]),
    },
  };
  await expectError(await fed(a, "links/accept", body, kid, seed(5)), 400, "request.invalid");
  a.srv.stop();
  b.srv.stop();
});

test("an invite dies with its issuer's rights", async () => {
  const [a, b] = [await fedTeam(), await fedTeam()];
  const role = (r: string) =>
    call(a.srv, "PATCH", "/v1/projects/shop/members/bob", a.alex, { role: r });
  await ok(role("admin"));
  const code = await invite(a, a.bob);
  await ok(role("member"));
  const e = await expectError(await accept(b, { code }), 400, "request.invalid");
  expect(String(e.error.message)).toContain("refused");
  expect(linksOf(b)).toEqual([]);
  a.srv.stop();
  b.srv.stop();
});

test("a revoke for another link ends nothing", async () => {
  const [a, b] = [await fedTeam(), await fedTeam()];
  await ok(accept(b, { code: await invite(a, a.alex) }));
  const k = fedKeyCurrent(getProjectDb(b.srv.state.projects, b.pid));
  if (k === null) throw new Error("no key");
  const r = await fed(a, "links/revoke", { from: b.pid, link: "AN-OLD-LINK" }, k.key_id, k.secret);
  expect(r.status).toBe(404);
  expect(linkOf(a).state).toBe("active");
  await ok(fed(a, "links/revoke", { from: b.pid, link: linkOf(b).id }, k.key_id, k.secret));
  expect(linkOf(a).state).toBe("revoked");
  a.srv.stop();
  b.srv.stop();
});

test("a lost answer retried through the API links one instance", async () => {
  for (const revokeFromA of [false, true]) {
    // A's public URL is a proxy that forwards to A but loses the answer to the first request.
    let first = true;
    let target = "";
    const proxy = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        const headers: Record<string, string> = {};
        for (const k of ["content-type", "content-digest", "signature-input", "signature"]) {
          const v = req.headers.get(k);
          if (v !== null) headers[k] = v;
        }
        const r = await fetch(`${target}${u.pathname}${u.search}`, {
          method: "POST",
          headers,
          body: await req.text(),
        });
        const text = await r.text();
        if (first) {
          first = false;
          // The target committed; the caller never hears it.
          return new Response(null, { status: 502 });
        }
        return new Response(text, {
          status: r.status,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const a = await fedTeam("shop", { publicUrl: `http://127.0.0.1:${proxy.port}` });
    target = a.url;
    const b = await fedTeam();
    const code = await invite(a, a.alex, { allow_dm: true });
    const r = await accept(b, { code, allow_dm: true });
    expect(r.status).toBe(400);
    expect(linksOf(a).length).toBe(1);
    // A retry asking for something else is refused; the same one works.
    await expectError(await accept(b, { code, allow_dm: false }), 409, "name.taken");
    const l = await ok(accept(b, { code, allow_dm: true }));
    const [la, lb] = [linkOf(a), linkOf(b)];
    expect([la.peer_link_id, lb.peer_link_id, l.id]).toEqual([lb.id, la.id, lb.id]);
    const [from, to, otherPid] = revokeFromA ? [a, b, b.pid] : [b, a, a.pid];
    const done = await ok(
      call(from.srv, "DELETE", `/v1/projects/shop/links/${otherPid}`, from.alex),
    );
    expect(done.peer_told).toBe(true);
    expect(linkOf(to).state).toBe("revoked");
    a.srv.stop();
    b.srv.stop();
    proxy.stop(true);
  }
});

test("a code pointing at an internal address makes no connection", async () => {
  const [a, b] = [await fedTeam(), await fedTeam()];
  const good = decode(await invite(a, a.alex));
  if (good === null) throw new Error("no code");
  let got = 0;
  const v6 = Bun.serve({
    hostname: "::1",
    port: 0,
    fetch: () => {
      got += 1;
      return new Response("");
    },
  });
  const e = await expectError(
    await accept(b, { code: encode({ ...good, url: `http://[::1]:${v6.port}` }) }),
    400,
    "request.invalid",
  );
  expect(String(e.error.message)).toContain("internal address");
  await Bun.sleep(100);
  expect([got, linksOf(b).length]).toEqual([0, 0]);
  v6.stop(true);
  a.srv.stop();
  b.srv.stop();
});

test("a code with a path in its project id is not a code, and callers name canonical ids", async () => {
  const [a, b] = [await fedTeam(), await fedTeam()];
  const good = decode(await invite(a, a.alex));
  if (good === null) throw new Error("no code");
  for (const project of [
    "../../v1/projects/shop/links",
    "x?y#z",
    "01JPEER0000000000000000000/../x",
  ]) {
    await expectError(
      await accept(b, { code: encode({ ...good, project }) }),
      400,
      "request.invalid",
    );
  }
  const kid = `${PEER}.k1`;
  for (const [pid, link] of [
    ["../x", "01JB1NK0000000000000000000"],
    [PEER, "B-LINK"],
  ] as const) {
    const body = acceptBody(good, pid, kid, seed(9));
    body.from.link_id = link;
    await expectError(await fed(a, "links/accept", body, kid, seed(9)), 400, "request.invalid");
  }
  expect(linksOf(a)).toEqual([]);
  a.srv.stop();
  b.srv.stop();
});
