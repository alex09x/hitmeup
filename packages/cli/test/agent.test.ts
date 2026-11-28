/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Acting as an agent: the key files (agentkey.rs tests), the file locks, and
// --as against a local server that checks each signature as the server does.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createPublicKey, verify } from "node:crypto";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindingDigest, sessionMessage } from "@hitmeup/proto";
import { rfc3339Ms } from "../src/agent.ts";
import * as keys from "../src/agentkey.ts";
import { type Env, EXIT_OK, run } from "../src/index.ts";
import { tryLock } from "../src/lock.ts";

const seed = keys.generate();
const signer = keys.signingKeyOf(seed);
const key = (_dir: string): keys.AgentKey => ({
  server: `http://127.0.0.1:${server.port}`,
  server_id: "S",
  project: "Shop",
  project_id: "P1",
  agent: "Builder",
  agent_id: "A1",
  device_id: "D1",
  store: "file",
  secret: keys.secretOf(seed),
});

let opened = 0;
let renewed = 0;
let refuseToken = "";
const tokens = new Set<string>();
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    const body =
      req.method === "POST" ? ((await req.json().catch(() => ({}))) as Record<string, string>) : {};
    if (u.pathname === "/v1/agent-auth/challenge") {
      return Response.json({
        challenge: `C${opened + renewed}`,
        expires_at: "2030-01-01T00:00:00Z",
      });
    }
    if (u.pathname === "/v1/agent-auth/session" || u.pathname === "/v1/agent-auth/renew") {
      const renew = u.pathname.endsWith("renew");
      const op = renew
        ? ({ op: "renew", sessionId: "S1", generation: renewed } as const)
        : ({ op: "open" } as const);
      const msg = sessionMessage({
        serverId: "S",
        projectId: "P1",
        agentId: "A1",
        deviceId: "D1",
        nonce: body.challenge as string,
        expiresAt: "2030-01-01T00:00:00Z",
        bindingDigest: bindingDigest(),
        op,
      });
      const ok = verify(
        null,
        Buffer.from(msg),
        createPublicKey(signer),
        Buffer.from(body.signature as string, "base64url"),
      );
      if (!ok)
        return Response.json(
          { error: { code: "auth.invalid", message: "Bad signature." } },
          { status: 401 },
        );
      if (renew) renewed += 1;
      else opened += 1;
      const token = `tok${opened}.${renewed}`;
      tokens.add(token);
      const expires = renew || opened > 1 ? "2030-01-01T00:00:00Z" : "1970-01-01T00:00:01Z";
      return Response.json({
        token,
        expires_at: expires,
        session: { id: "S1", alias: "s1", generation: renewed },
      });
    }
    const token = req.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
    if (!tokens.has(token) || token === refuseToken) {
      return Response.json(
        { error: { code: "auth.invalid", message: "Unknown token." } },
        { status: 401 },
      );
    }
    return Response.json({ items: [], token, path: u.pathname + u.search });
  },
});
afterAll(() => server.stop(true));

let dir = "";
let out = "";
let errText = "";
const env = (now = 0): Env => ({
  configDir: dir,
  out: (s) => {
    out += s;
  },
  err: (s) => {
    errText += s;
  },
  write: () => {},
  var: () => undefined,
  openUrl: () => false,
  sleep: async () => {},
  hostname: "laptop",
  prompt: () => undefined,
  now: () => now,
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmu-agent-"));
  out = "";
  errText = "";
});

describe("agent keys", () => {
  test("addresses and files", () => {
    expect(keys.parseAddress("Shop/Builder")).toEqual(["shop", "builder"]);
    expect(keys.parseAddress("@shop/@builder")).toEqual(["shop", "builder"]);
    for (const bad of ["shop", "/b", "s/", "a/b/c"]) expect(keys.parseAddress(bad)).toBeUndefined();
    const k = key(dir);
    keys.save(dir, k);
    const back = keys.load(dir, "shop", "BUILDER");
    expect(back).toEqual(k);
    expect(keys.publicKey(keys.signingKey(back as keys.AgentKey))).toBe(keys.publicKey(signer));
    expect(statSync(join(dir, "agents/shop/builder.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "agents/shop")).mode & 0o777).toBe(0o700);
    expect(() => keys.signingKey({ ...k, secret: "short" })).toThrow(/damaged agent key/);
  });

  test("a pending enrollment is exclusive, and a lock has one holder", () => {
    const k = key(dir);
    keys.savePending(dir, k);
    expect(() => keys.savePending(dir, k)).toThrow(/EEXIST/);
    expect(keys.loadPending(dir, "shop", "builder")).toEqual(k);
    keys.dropPending(dir, "shop", "builder");
    expect(keys.loadPending(dir, "shop", "builder")).toBeUndefined();
    const held = keys.enrollLock(dir, "shop", "builder");
    expect(held).toBeDefined();
    expect(keys.enrollLock(dir, "shop", "builder")).toBeUndefined();
    held?.close();
    const again = tryLock(join(dir, "agents/shop/builder.enroll.lock"));
    expect(again).toBeDefined();
    again?.close();
  });

  test("RFC 3339 times as unix ms", () => {
    expect(rfc3339Ms("1970-01-01T00:00:00Z")).toBe(0);
    expect(rfc3339Ms("1970-01-01T00:00:01.5Z")).toBe(1500);
    expect(rfc3339Ms("2026-11-16T00:00:00Z")).toBe(1_794_787_200_000);
    expect(rfc3339Ms("garbage")).toBe(0);
  });
});

describe("--as", () => {
  test("signs in, keeps the session, renews it near expiry, and signs in again when refused", async () => {
    keys.save(dir, key(dir));
    expect(await run(["--as", "shop/builder", "--json", "inbox"], env())).toBe(EXIT_OK);
    expect(opened).toBe(1);
    // The project defaults to the agent's own.
    expect(JSON.parse(out).path).toBe("/v1/inbox?state=unacked&project=P1");
    // The first session expires at once: the next command renews it.
    out = "";
    await run(["--as", "shop/builder", "--json", "inbox"], env(10_000));
    expect(renewed).toBe(1);
    const renewedToken = JSON.parse(out).token as string;
    // Still fresh: no new sign-in.
    out = "";
    await run(["--as", "shop/builder", "--json", "inbox"], env(10_000));
    expect([opened, renewed]).toEqual([1, 1]);
    // The server refuses the cached token: one new sign-in, and the command succeeds.
    refuseToken = renewedToken;
    out = "";
    expect(await run(["--as", "shop/builder", "--json", "inbox"], env(10_000))).toBe(EXIT_OK);
    expect(opened).toBe(2);
    expect(JSON.parse(out).token).not.toBe(renewedToken);
  });

  test("an agent that is not enrolled here is told how to enroll", async () => {
    expect(await run(["--as", "shop/other", "inbox"], env())).toBe(1);
    expect(errText).toBe(
      "hmu: shop/other isn't enrolled on this machine; run `hmu agent enroll shop/other`\n",
    );
  });
});
