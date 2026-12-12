/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Account-owned machines (hitmeup-server tests/worker_machine.rs,
// worker_machine/store.rs).

import { expect, test } from "bun:test";
import { reportToWire, signingString } from "@hitmeup/proto";
import { disableAccount } from "@hitmeup/store/src/server/accounts.ts";
import { resolveAccountToken } from "@hitmeup/store/src/server/tokens.ts";
import {
  enrollWorker,
  openWorkerSession,
  resolveWorkerSession,
  revokeWorker,
  worker,
  workerChallenge,
  workerNonce,
  workersOf,
} from "@hitmeup/store/src/server/workers.ts";
import { hash } from "../src/secret.ts";
import { now as stNow } from "../src/state.ts";
import { workerCaller, workerLive } from "../src/worker/auth.ts";
import { CHALLENGE_TTL_MS, SESSION_TTL_MS } from "../src/worker/machines.ts";
import { key, publicKey } from "./agent.ts";
import { getAuth, post, testServer } from "./support.ts";
import { type Json, login } from "./team.ts";
import { challenge, enrollMachine, machineSession, proof, report, request } from "./worker.ts";

const callerOf = (s: ReturnType<typeof testServer>, token: string) =>
  workerCaller(new Headers({ authorization: `Bearer ${token}` }), s.state);

test("a report with unavailable roles is stored, and one without is still accepted", async () => {
  const s = testServer();
  const [human] = login(s, "owner");
  const k = key(8);
  const id = await enrollMachine(s, human, k);
  const token = await machineSession(s, id, k);
  const unavailable = [
    { project_id: "shop", repo: "web", role: "build", why: "waiting for unfinished work" },
  ];
  const body = { ...report(), unavailable };
  expect((await request(s, "PUT", "/v1/worker/report", token, body)).status).toBe(204);
  const kept = worker(s.db, id);
  expect(kept?.report == null ? null : reportToWire(kept.report)).toEqual(body);
  const listed = (await (await getAuth(s, "/v1/me/workers", human)).json()) as Json;
  expect((listed.items?.[0] as { report?: Json } | undefined)?.report?.unavailable).toEqual(
    unavailable,
  );
  const long = { ...body, unavailable: [{ ...unavailable[0], why: "x".repeat(301) }] };
  expect((await request(s, "PUT", "/v1/worker/report", token, long)).status).toBe(400);
  expect((await request(s, "PUT", "/v1/worker/report", token, report())).status).toBe(204);
  const after = worker(s.db, id);
  expect(after?.report?.unavailable).toBeUndefined();
});

test("a drain report older than the stored one is answered 204 and changes nothing", async () => {
  const s = testServer();
  const [human] = login(s, "owner");
  const k = key(9);
  const id = await enrollMachine(s, human, k);
  const token = await machineSession(s, id, k);
  const put = (body: unknown) => request(s, "PUT", "/v1/worker/report", token, body);
  const holds = { holds: [{ lane: "group-releases", project: "shop", id: "G1" }] };
  expect((await put({ ...report(), seq: 5 })).status).toBe(204);
  expect((await put({ ...report(), seq: 4, draining: holds })).status).toBe(204);
  expect(worker(s.db, id)?.report?.draining).toBeUndefined();
  expect(worker(s.db, id)?.report?.seq).toBe(5);
  expect((await put({ ...report(), seq: 6, draining: holds })).status).toBe(204);
  expect(worker(s.db, id)?.report?.draining).toEqual(holds);
  // A bad seq is refused like any bad report; a dead session is still 401.
  expect((await put({ ...report(), seq: -1 })).status).toBe(400);
  expect((await request(s, "PUT", "/v1/worker/report", "", { ...report(), seq: 1 })).status).toBe(
    401,
  );
});

test("enrollment, reports and credential separation", async () => {
  const s = testServer();
  const [human, owner] = login(s, "owner");
  const [foreign] = login(s, "foreign");
  const k = key(7);
  const id = await enrollMachine(s, human, k);
  expect(await enrollMachine(s, human, k)).toBe(id);
  const stored = worker(s.db, id);
  expect(stored?.account_id).toBe(owner);
  expect(Buffer.from(stored?.public_key ?? []).toString("base64url")).toBe(publicKey(k));
  expect(workersOf(s.db, owner).length).toBe(1);
  const own = (await (await getAuth(s, "/v1/me/workers", human)).json()) as Json;
  expect(own.items?.[0]?.id).toBe(id);
  expect(own.items?.[0]?.public_key).toBeUndefined();
  const other = (await (await getAuth(s, "/v1/me/workers", foreign)).json()) as Json;
  expect(other.items).toEqual([]);
  const token = await machineSession(s, id, k);
  const c = callerOf(s, token);
  expect([c.account_id, c.worker_id]).toEqual([owner, id]);
  expect(workerLive(s.state, c)).toBe(true);
  expect((await request(s, "PUT", "/v1/worker/report", token, report())).status).toBe(204);
  const kept = worker(s.db, id);
  expect(kept?.last_seen_at).not.toBeNull();
  expect(kept?.report == null ? null : reportToWire(kept.report)).toEqual(report());
  const h = hash(token);
  expect(resolveWorkerSession(s.db, h, stNow(s.state))).toEqual({
    worker_id: id,
    account_id: owner,
  });
  expect(resolveAccountToken(s.db, h)).toBeNull();
  for (const path of ["/v1/me", "/v1/me/workers", "/v1/inbox"]) {
    expect((await getAuth(s, path, token)).status).toBe(401);
  }
  for (const t of ["", human, "hmu_a_01ARZ3NDEKTSV4RRFFQ69G5FAV_fake"]) {
    expect((await request(s, "PUT", "/v1/worker/report", t, report())).status).toBe(401);
  }
  expect((await request(s, "DELETE", `/v1/me/workers/${id}`, foreign, {})).status).toBe(404);
  for (const body of [
    { name: "x", public_key: "short" },
    { name: "x", public_key: Buffer.alloc(32).toString("base64url") },
  ]) {
    expect((await request(s, "POST", "/v1/me/workers", human, body)).status).toBe(400);
  }
  const stolen = { name: "stolen", public_key: publicKey(k) };
  expect((await request(s, "POST", "/v1/me/workers", foreign, stolen)).status).toBe(403);
  const recovery = s.browserLogin(c.account_id, "recovery");
  for (const method of ["GET", "POST"]) {
    const r = await s.send("/v1/me/workers", {
      method,
      headers: {
        "Hmu-Version": "1",
        Cookie: recovery.cookie,
        "Hmu-CSRF": recovery.csrf,
        "content-type": "application/json",
      },
      ...(method === "POST"
        ? { body: JSON.stringify({ name: "x", public_key: publicKey(k) }) }
        : {}),
    });
    expect(r.ok).toBe(false);
  }
});

test("single-use proofs bind the worker key and server and expire", async () => {
  const s = testServer();
  const [human] = login(s, "owner");
  const [k, otherKey] = [key(8), key(9)];
  const id = await enrollMachine(s, human, k);
  const other = await enrollMachine(s, human, otherKey);
  const path = `/v1/workers/${id}/session`;
  const c = await challenge(s, id);
  expect((await post(s, path, proof(c, id, otherKey))).ok).toBe(false);
  expect((await post(s, path, proof({ ...c, server_id: "foreign-server" }, id, k))).ok).toBe(false);
  expect((await post(s, `/v1/workers/${other}/session`, proof(c, other, k))).ok).toBe(false);
  const body = proof(c, id, k);
  const [a, b] = await Promise.all([post(s, path, body), post(s, path, body)]);
  expect(a.ok).not.toBe(b.ok);
  expect((await post(s, path, body)).ok).toBe(false);
  const expired = await challenge(s, id);
  s.clock.advance(CHALLENGE_TTL_MS);
  expect((await post(s, path, proof(expired, id, k))).ok).toBe(false);
  const token = await machineSession(s, id, k);
  const caller = callerOf(s, token);
  s.clock.advance(SESSION_TTL_MS);
  expect(workerLive(s.state, caller)).toBe(false);
  expect((await request(s, "PUT", "/v1/worker/report", token, report())).status).toBe(401);
});

test("revocation and a disabled owner refuse sessions and pending proofs", async () => {
  const s = testServer();
  const [human, owner] = login(s, "owner");
  let k = key(10);
  let id = await enrollMachine(s, human, k);
  let token = await machineSession(s, id, k);
  let caller = callerOf(s, token);
  let pending = await challenge(s, id);
  expect((await request(s, "DELETE", `/v1/me/workers/${id}`, human, {})).status).toBe(204);
  expect(workerLive(s.state, caller)).toBe(false);
  expect((await request(s, "PUT", "/v1/worker/report", token, report())).status).toBe(401);
  expect((await post(s, `/v1/workers/${id}/session`, proof(pending, id, k))).ok).toBe(false);
  expect((await post(s, `/v1/workers/${id}/challenge`, {})).ok).toBe(false);
  expect(await enrollMachine(s, human, k)).toBe(id);
  expect(worker(s.db, id)?.revoked_at).not.toBeNull();
  k = key(11);
  id = await enrollMachine(s, human, k);
  token = await machineSession(s, id, k);
  caller = callerOf(s, token);
  pending = await challenge(s, id);
  disableAccount(s.db, owner, stNow(s.state));
  expect(workerLive(s.state, caller)).toBe(false);
  expect((await request(s, "PUT", "/v1/worker/report", token, report())).status).toBe(401);
  expect((await post(s, `/v1/workers/${id}/session`, proof(pending, id, k))).ok).toBe(false);
  expect((await post(s, `/v1/workers/${id}/challenge`, {})).ok).toBe(false);
});

test("reports reject commands, secrets, unknown fields and excessive metadata", async () => {
  const s = testServer();
  const [human] = login(s, "owner");
  const k = key(12);
  const id = await enrollMachine(s, human, k);
  const token = await machineSession(s, id, k);
  const recipe = (f: (r: Json) => void) => {
    const r = report();
    f((r.recipes as Json[])[0] as Json);
    return r;
  };
  const template = (f: (t: Json) => void) => {
    const r = report();
    f((r.templates as Json[])[0] as Json);
    return r;
  };
  const bad: Json[] = ["sh -c whoami", "API_KEY=secret", "/bin/sh", "name\nnext", "<script>"].map(
    (label) =>
      recipe((r) => {
        r.recipe = label;
      }),
  );
  bad.push(recipe((r) => Object.assign(r, { argv: ["sh"] })));
  bad.push(template((t) => Object.assign(t, { checks: [["x".repeat(2049)]] })));
  bad.push(template((t) => Object.assign(t, { timeout_s: 86401 })));
  bad.push(template((t) => Object.assign(t, { digest: "invalid" })));
  bad.push({ ...report(), slot: 65 });
  bad.push({ ...report(), recipes: Array(65).fill((report().recipes as Json[])[0]) });
  for (const r of bad)
    expect((await request(s, "PUT", "/v1/worker/report", token, r)).status).toBe(400);
  expect(worker(s.db, id)?.report).toBeNull();
  // A catalog's machine names no tool or model for its recipes.
  const bare = recipe((r) => {
    delete r.tool;
    delete r.model;
  });
  expect((await request(s, "PUT", "/v1/worker/report", token, bare)).ok).toBe(true);
  const kept = worker(s.db, id)?.report?.recipes[0];
  expect([kept?.tool, kept?.model]).toEqual(["", ""]);
});

test("the exact signing bytes are domain separated without a trailing newline", () => {
  expect(signingString("S", "W", "C", "N")).toBe("hmu-worker-v1\nS\nW\nC\nN");
});

test("machine proofs survive a reopen and a revoke ends them", () => {
  const s = testServer();
  const [, owner] = login(s, "owner");
  const w = enrollWorker(
    s.db,
    owner,
    "mac",
    new Uint8Array(Buffer.from(publicKey(key(13)), "base64url")),
    0,
  );
  workerChallenge(s.db, w.id, hash("challenge"), "nonce", 1000, 0);
  expect(workerNonce(s.db, w.id, hash("challenge"), 1)).toBe("nonce");
  openWorkerSession(s.db, w.id, hash("challenge"), hash("token"), 2000, 1);
  expect(() => openWorkerSession(s.db, w.id, hash("challenge"), hash("replay"), 2000, 1)).toThrow();
  expect(resolveWorkerSession(s.db, hash("token"), 2)).not.toBeNull();
  revokeWorker(s.db, owner, w.id, 3);
  expect(resolveWorkerSession(s.db, hash("token"), 4)).toBeNull();
  expect(workerNonce(s.db, w.id, hash("challenge"), 4)).toBeNull();
});
