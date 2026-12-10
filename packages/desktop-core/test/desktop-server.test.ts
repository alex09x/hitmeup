/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The desktop logic against a real server (crates/hitmeup-desktop-core/
// tests/desktop_server.rs): a sign-in as a `desktop` device, approved in the
// browser, kept (with its CA file by a stable path) and forgotten; the
// outbox keeps a message while the server is unreachable and sends it once
// when it is back; a lost answer is the same message within the key's
// memory, and uncertain after it (where the same key would make a second
// message).

import { expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { admin, Client, ClientError, messages } from "@hitmeup/client";
import { Outbox } from "../src/outbox.ts";
import { clientSender } from "../src/outbox-send.ts";
import { AUTO_RETRY_MS, type Sender } from "../src/outbox-types.ts";
import * as session from "../src/session.ts";
import { tempDir } from "./script.ts";
import { count, server, shopOfOlga, signedIn, signedInWith } from "./server.ts";

// Real servers and sign-ins.
setDefaultTimeout(60_000);

/** Sends through the client, then loses the answer. */
const lostAfter = (c: Client): Sender => ({
  async post(project, request, key) {
    await messages.send(c, project, request, key);
    throw ClientError.transport("the answer was lost");
  },
});

const close = (o: Outbox) => o.close();

test("a desktop sign-in is kept and forgotten", async () => {
  const srv = server();
  const dir = tempDir();
  const s = await signedIn(srv, dir, "nora");
  expect(s.username).toBe("nora");
  expect(session.load(dir)).toEqual(s);
  const me = await session.clientOf(s).me();
  expect([me.device.kind, me.device.id]).toEqual(["desktop", s.device_id]);
  expect(me.device.client.startsWith("hitmeup-desktop/")).toBe(true);
  expect(statSync(join(dir, "session.json")).mode & 0o777).toBe(0o600);
  session.forget(dir);
  expect(session.load(dir)).toBeUndefined();
  session.forget(dir);
  const home = (k: string) => (k === "HOME" ? "/srv/a" : undefined);
  expect(session.defaultDir(home)).toBe("/srv/a/.config/hitmeup-desktop");
  const own = (k: string) => (k === "HITMEUP_DESKTOP_DIR" ? "/d" : undefined);
  expect(session.defaultDir(own)).toBe("/d");
});

test("a CA file is kept by its canonical path", async () => {
  const srv = server();
  const dir = tempDir();
  // A CA file given relative to the working directory (any readable PEM
  // file: the server here is plain HTTP on loopback).
  const ca = join(tempDir(), "ca.pem");
  writeFileSync(ca, "-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n");
  const abs = realpathSync(ca);
  const rel = relative(process.cwd(), abs);
  const nora = srv.createAccount("nora");
  const p = await session.begin(srv.url, "studio", rel);
  srv.approve(p.userCode, nora.id);
  const s = await p.complete(dir, async () => {});
  expect(s.ca_file).toBe(abs);
  const restored = session.load(dir);
  expect(restored?.ca_file).toBe(abs);
  if (restored !== undefined) await session.clientOf(restored).me();
  // A missing file is refused at once.
  let refused: unknown;
  try {
    await session.begin(srv.url, "studio", "no/such/ca.pem");
  } catch (e) {
    refused = e;
  }
  expect((refused as ClientError).kind).toBe("config");
});

test("the outbox waits offline, sends once, and a lost answer is the same message", async () => {
  const srv = server();
  const dir = tempDir();
  const s = await signedIn(srv, dir, "nora");
  const client = session.clientOf(s);
  const pid = ((await admin.createProject(client, "shop")) as { id: string }).id;
  srv.addProjectMember(pid, srv.createAccount("bob"), "member");
  const o = Outbox.open(dir, s.device_id, s.username);
  try {
    const id = o.add(pid, { chat: "dm:@bob", body: "written offline" }, 1_000);
    // The server is unreachable (nothing listens there).
    const offline = new Client("http://127.0.0.1:1").withToken(s.token);
    expect((await o.flush(clientSender(offline), () => 1_000)).waiting).toBe(1);
    expect(count(srv, pid, "written offline")).toBe(0);
    expect((await o.flush(clientSender(client), () => 10_000)).sent).toBe(1);
    expect(count(srv, pid, "written offline")).toBe(1);
    const first = o.get(id)?.state;
    if (first?.state !== "sent") throw new Error("sent");
    // Accepted, the answer lost: the next try is the same message.
    const lost = o.add(pid, { chat: "dm:@bob", body: "answer lost" }, 20_000);
    expect((await o.flush(lostAfter(client), () => 20_000)).waiting).toBe(1);
    expect(count(srv, pid, "answer lost")).toBe(1);
    await o.flush(clientSender(client), () => 30_000);
    const again = o.get(lost)?.state;
    if (again?.state !== "sent") throw new Error("sent");
    expect(again.message_id).not.toBe(first.message_id);
    // One message, not two.
    expect(count(srv, pid, "answer lost")).toBe(1);
  } finally {
    close(o);
  }
});

test("past the key's memory a lost answer is uncertain, not sent again", async () => {
  const srv = server();
  const dir = tempDir();
  const s = await signedIn(srv, dir, "nora");
  const client = session.clientOf(s);
  const pid = ((await admin.createProject(client, "shop")) as { id: string }).id;
  srv.addProjectMember(pid, srv.createAccount("bob"), "member");
  let o = Outbox.open(dir, s.device_id, s.username);
  const id = o.add(pid, { chat: "dm:@bob", body: "once only" }, 1_000);
  await o.flush(lostAfter(client), () => 1_000);
  expect(count(srv, pid, "once only")).toBe(1);
  // A day offline, on both clocks.
  srv.clock.advance(24 * 3_600_000 + 1);
  const later = 1_000 + AUTO_RETRY_MS + 3_600_001;
  expect((await o.flush(clientSender(client), () => later)).uncertain).toBe(1);
  // Not sent again.
  expect(count(srv, pid, "once only")).toBe(1);
  close(o);
  o = Outbox.open(dir, s.device_id, s.username);
  try {
    const e = o.get(id);
    expect(e?.state).toMatchObject({ state: "uncertain", released: false });
    // Why: the server no longer knows the key; it would be a second message.
    if (e !== undefined) await messages.send(client, pid, e.request, e.id);
    expect(count(srv, pid, "once only")).toBe(2);
  } finally {
    close(o);
  }
});

test("a denial after a lost answer never resends under the same key", async () => {
  const srv = server();
  const dir = tempDir();
  const [s, [olga, olgaToken], , pid] = await shopOfOlga(srv, dir, "nora");
  const nora = session.clientOf(s);
  await admin.createGroup(olga, pid, { name: "g", members: ["@nora"] });
  let o = Outbox.open(dir, s.device_id, s.username);
  const id = o.add(pid, { chat: "#g", body: "only once" }, 1_000);
  await o.flush(lostAfter(nora), () => 1_000);
  expect(count(srv, pid, "only once")).toBe(1);
  // nora loses the seat; the retry is refused before any replay.
  const url = `${srv.url}/v1/projects/${pid}/groups/g/members/nora`;
  const headers = { "Hmu-Version": "1", Authorization: `Bearer ${olgaToken}` };
  expect((await fetch(url, { method: "DELETE", headers })).ok).toBe(true);
  await o.flush(clientSender(nora), () => 10_000);
  expect(o.get(id)?.state).toMatchObject({ state: "uncertain", released: false });
  expect([o.cancel(id), o.retry(id, 10_000)]).toEqual([false, false]);
  // Rejoined, a day later, reopened: nothing goes on its own.
  const put = await fetch(url, {
    method: "PUT",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ role: "member" }),
  });
  expect(put.ok).toBe(true);
  srv.clock.advance(24 * 3_600_000 + 1);
  close(o);
  o = Outbox.open(dir, s.device_id, s.username);
  try {
    await o.flush(clientSender(nora), () => 10_000 + AUTO_RETRY_MS + 3_600_000);
    // No second copy.
    expect(count(srv, pid, "only once")).toBe(1);
    expect(o.get(id)?.state.state).toBe("uncertain");
  } finally {
    close(o);
  }
});

/** The temp files left in `dir`. */
const temps = (dir: string) => readdirSync(dir).filter((n) => n.endsWith(".tmp")).length;

test("a cancel between staging and commit keeps the saved session", async () => {
  // The move to another attempt and the commit are one order: a cancel
  // after staging wins.
  const srv = server();
  const dir = tempDir();
  const [before, nora] = await signedInWith(srv, dir, "nora");
  const attempts = new session.Attempts();
  const n = attempts.next();
  const p = await session.begin(srv.url, "studio-2");
  srv.approve(p.userCode, nora.id);
  const fresh = await p.approved(async () => {});
  expect(fresh.token).not.toBe(before.token);
  const staged = session.stage(dir, fresh);
  expect(temps(dir)).toBe(1);
  expect(attempts.next()).toBe(n + 1);
  // Given up first: not put in place.
  expect(staged.commitIf(attempts, n)).toBeUndefined();
  // The saved session stays, and the staged file is gone.
  expect(session.load(dir)).toEqual(before);
  expect(temps(dir)).toBe(0);
  // The current attempt's commit goes in.
  const m = attempts.current();
  const q = await session.begin(srv.url, "studio-3");
  srv.approve(q.userCode, nora.id);
  const saved = session.stage(dir, await q.approved(async () => {})).commitIf(attempts, m);
  if (saved === undefined) throw new Error("not saved");
  expect(session.load(dir)).toEqual(saved);
});

test("only the current attempt runs", () => {
  const attempts = new session.Attempts();
  const n = attempts.next();
  expect(attempts.whileCurrent(n, () => "in place")).toBe("in place");
  attempts.next();
  expect(attempts.current()).toBe(n + 1);
  expect(attempts.whileCurrent(n, () => "late")).toBeUndefined();
});
