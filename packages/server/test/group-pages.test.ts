/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Pages of a shared group's log for a linked project (hitmeup-server
// tests/group_pages.rs): signed with the caller's pinned key, answered
// signed for that request; retention is settled first (an expired, not yet
// swept message is served as a header); redacted headers carry the owner's
// own signature; strangers, other keys and unshared groups get nothing.

import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ulid } from "@hitmeup/proto";
import { fedKeyCurrent } from "@hitmeup/store/src/project/fed-keys.ts";
import { groupPage } from "@hitmeup/store/src/project/group-page.ts";
import { groupByName } from "@hitmeup/store/src/project/groups.ts";
import { links, revokeLink } from "@hitmeup/store/src/project/links.ts";
import { verifyPlain } from "../src/ed25519.ts";
import { sign, verifyAnswer } from "../src/fed/sig.ts";
import { getProjectDb } from "../src/projects.ts";
import { accept, fedTeam, invite } from "./fed-support.ts";
import { call, type Json, ok, type Team } from "./team.ts";

/** A signed POST to `owner`'s `/fed/v1/{pid}/{what}`: the response, and the request's nonce and digest. */
async function signed(owner: Team, what: string, body: unknown, kid: string, seed: Uint8Array) {
  const path = `/fed/v1/${owner.pid}/${what}`;
  const bytes = JSON.stringify(body);
  const nonce = ulid();
  const at = Math.floor(owner.srv.clock.nowMs() / 1000);
  const headers = sign(
    { method: "POST", uri: `${owner.srv.state.config.public_url}${path}`, body: bytes },
    kid,
    seed,
    at,
    60,
    nonce,
  );
  const r = await owner.srv.send(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: bytes,
  });
  return { r, nonce, digest: headers["content-digest"] };
}

const pageOf = async (r: Response) => JSON.parse(String(((await r.json()) as Json).answer)) as Json;

test("a linked project reads signed, settled pages", async () => {
  const [a, b] = [await fedTeam(), await fedTeam()];
  await ok(
    call(a.srv, "POST", "/v1/projects/shop/groups", a.alex, { name: "dev", members: ["@bob"] }),
  );
  const code = await invite(a, a.alex, { share: ["#ops"] });
  await ok(accept(b, { code }));
  const adb = getProjectDb(a.srv.state.projects, a.pid);
  const ops = groupByName(adb, "ops")?.id ?? "";
  const dev = groupByName(adb, "dev")?.id ?? "";
  const send = async (body: Json) => String(((await a.sent(a.alex, body)).message as Json).id);
  const m1 = await send({ chat: "#ops", body: "one" });
  const m2 = await send({ chat: "#ops", body: "two", ttl: "1m" });
  await send({ chat: "#ops", body: "three" });
  await ok(call(a.srv, "DELETE", `/v1/projects/shop/messages/${m1}`, a.alex));
  // m2 is past its ttl; the cleanup hasn't run.
  a.srv.clock.advance(120_000);
  // B's key, as pinned by A for this link.
  const k = fedKeyCurrent(getProjectDb(b.srv.state.projects, b.pid));
  if (k === null) throw new Error("B's key");
  const what = `groups/${ops}/since`;
  const { r, nonce, digest } = await signed(a, what, { from: b.pid, after: 0 }, k.key_id, k.secret);
  expect(r.status).toBe(200);
  const v = (await r.json()) as Json;
  // The answer is A's, for this very request.
  const akey = fedKeyCurrent(adb);
  if (akey === null) throw new Error("A's key");
  const text = String(v.answer);
  verifyAnswer(nonce, digest, text, String(v.signature), akey.public);
  const page = JSON.parse(text) as Json;
  expect([page.group_id, page.epoch]).toEqual([ops, 1]);
  const entries = page.entries as Json[];
  // 1 the directory, 2 m1, 3 m2, 4 three, 5 m1 deleted, 6 m2 expired (settled for this page).
  expect(entries.map((e) => e.gseq)).toEqual([1, 2, 3, 4, 5, 6]);
  const dir = JSON.parse(String(entries[0]?.body)) as Json;
  expect([dir.kind, dir.group_id]).toEqual(["directory.changed", ops]);
  // until and head from the same snapshot, after the settlement.
  expect([page.until, page.head]).toEqual([6, 6]);
  // Headers: signed by A on their own, no payload, the original digest.
  for (const i of [1, 2]) {
    const e = entries[i] as Json;
    expect(e.body ?? null).toBeNull();
    const header = String(e.header);
    const sigb = new Uint8Array(Buffer.from(String(e.header_sig), "base64"));
    expect(verifyPlain(akey.public, header, sigb)).toBe(true);
    const h = JSON.parse(header) as Json;
    expect([h.group_id, h.authority]).toEqual([ops, a.pid]);
    expect(header).not.toContain('"one"');
    expect(header).not.toContain('"two"');
    // It still names the message's sender and creation time.
    const sender = h.sender as Json;
    expect([
      sender.project_id,
      typeof sender.principal_id,
      Number.isInteger(h.message_created_at),
    ]).toEqual([a.pid, "string", true]);
  }
  // Small pages: contiguous, after <= until <= head.
  let after = 0;
  const seen: unknown[] = [];
  while (after < 6) {
    const p = await pageOf(
      (await signed(a, what, { from: b.pid, after, limit: 2 }, k.key_id, k.secret)).r,
    );
    const [until, head] = [Number(p.until), Number(p.head)];
    expect(after < until && until <= head && until - after <= 2).toBe(true);
    for (const e of p.entries as Json[]) seen.push(e.gseq);
    after = until;
  }
  expect(seen).toEqual([1, 2, 3, 4, 5, 6]);
  const h2 = JSON.parse(String(entries[2]?.header)) as Json;
  expect([h2.message_id, h2.reason]).toEqual([m2, "expired"]);
  // Full entries: the digest is SHA-256 of the body text.
  const full = entries[3] as Json;
  const body = String(full.body);
  expect(full.original_digest).toBe(createHash("sha256").update(body).digest("hex"));
  expect(body).toContain('"three"');
  // A group not shared over this link; another key; a stranger.
  expect(
    (await signed(a, `groups/${dev}/since`, { from: b.pid }, k.key_id, k.secret)).r.status,
  ).toBe(404);
  const other = new Uint8Array(32).fill(9);
  expect((await signed(a, what, { from: b.pid }, k.key_id, other)).r.status).toBe(401);
  const stranger = ulid();
  expect((await signed(a, what, { from: stranger }, `${stranger}.k1`, other)).r.status).toBe(404);
  // The export snapshot itself checks the same link instance: once revoked, no page is built.
  const link = links(adb)[0]?.id ?? "";
  const now = a.srv.clock.nowMs();
  expect(groupPage(adb, link, ops, 0, 10, now)).not.toBeNull();
  revokeLink(adb, link, now);
  expect(groupPage(adb, link, ops, 0, 10, now)).toBeNull();
});
