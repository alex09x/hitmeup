/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// `hmu agent enroll` against a local server that checks the proof as the
// server does: a fresh enrollment, a refusal, an interrupted one finished by
// its fingerprint, and the target rules of enroll.rs.

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createPublicKey, verify } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enrollMessage, fingerprint } from "@hitmeup/proto";
import * as keys from "../src/agentkey.ts";
import { absoluteCa, pick } from "../src/enroll.ts";
import { type Env, EXIT_OK, run } from "../src/index.ts";

let mode: "ok" | "refuse" | "down" = "ok";
const devices: { id: string; name: string; fingerprint: string; revoked_at: null }[] = [];
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const u = new URL(req.url);
    const body =
      req.method === "POST" ? ((await req.json().catch(() => ({}))) as Record<string, string>) : {};
    if (u.pathname === "/v1/projects/shop/agents/builder/enrollment-codes")
      return Response.json({ code: "OWNER-CODE" });
    if (u.pathname === "/v1/projects/shop/agents/builder/devices")
      return Response.json({ items: devices });
    if (u.pathname === "/v1/enroll/challenge") {
      return Response.json({
        server_id: "S",
        project_id: "P1",
        agent_id: "A1",
        nonce: `N-${body.code}`,
      });
    }
    if (u.pathname === "/v1/enroll") {
      const msg = enrollMessage("S", "P1", "A1", body.nonce as string, body.public_key as string);
      const pub = createPublicKey({
        key: { kty: "OKP", crv: "Ed25519", x: body.public_key as string },
        format: "jwk",
      });
      const ok = verify(
        null,
        Buffer.from(msg),
        pub,
        Buffer.from(body.proof as string, "base64url"),
      );
      if (!ok)
        return Response.json(
          { error: { code: "enroll.proof", message: "Bad proof." } },
          { status: 400 },
        );
      const fp = fingerprint(Buffer.from(body.public_key as string, "base64url"));
      const d = { id: "D7", name: body.device_name as string, fingerprint: fp, revoked_at: null };
      devices.push(d);
      if (mode === "refuse")
        return Response.json(
          { error: { code: "enroll.code_used", message: "Used." } },
          { status: 409 },
        );
      // The device is made, but the answer is lost.
      if (mode === "down") return new Response("down", { status: 502 });
      return Response.json({ device: d });
    }
    if (u.pathname === "/v1/agent-auth/challenge")
      return Response.json({ challenge: "C", expires_at: "2030-01-01T00:00:00Z" });
    if (u.pathname === "/v1/agent-auth/session") {
      return Response.json({
        token: "tok",
        expires_at: "2030-01-01T00:00:00Z",
        session: { id: "S1", alias: "s1", generation: 0 },
      });
    }
    return Response.json({ error: { code: "request.not_found", message: "No." } }, { status: 404 });
  },
});
afterAll(() => server.stop(true));
const origin = `http://127.0.0.1:${server.port}`;

let dir = "";
let out = "";
let errText = "";
const env = (vars: Record<string, string>): Env => ({
  configDir: dir,
  out: (s) => {
    out += s;
  },
  err: (s) => {
    errText += s;
  },
  write: () => {},
  var: (k) => vars[k],
  openUrl: () => false,
  sleep: async () => {},
  hostname: "laptop",
  prompt: () => undefined,
  now: () => 0,
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hmu-enroll-"));
  out = "";
  errText = "";
  mode = "ok";
  devices.length = 0;
});
const owner = { HMU_SERVER: origin, HMU_TOKEN: "owner" };

describe("enroll", () => {
  test("the owner's login issues the code; the key is saved and the pending one goes", async () => {
    expect(await run(["agent", "enroll", "Shop/Builder"], env(owner))).toBe(EXIT_OK);
    expect(out).toMatch(
      /^Enrolled this machine as shop\/builder: device D7 \(laptop\), key SHA256:[0-9a-f]{32}\.\n$/,
    );
    const k = keys.load(dir, "shop", "builder");
    expect(k).toMatchObject({
      server: origin,
      project_id: "P1",
      agent_id: "A1",
      device_id: "D7",
      store: "file",
    });
    expect(keys.loadPending(dir, "shop", "builder")).toBeUndefined();
    errText = "";
    expect(await run(["agent", "enroll", "shop/builder"], env(owner))).toBe(1);
    expect(errText).toContain("is already enrolled on this machine (device D7)");
  });

  test("a definite refusal drops the pending key; no code at all is said", async () => {
    mode = "refuse";
    expect(await run(["agent", "enroll", "shop/builder"], env(owner))).toBe(3);
    expect(keys.loadPending(dir, "shop", "builder")).toBeUndefined();
    errText = "";
    expect(await run(["agent", "enroll", "shop/builder"], env({ HMU_SERVER: origin }))).toBe(1);
    expect(errText).toContain("an enrollment code is needed");
  });

  test("an interrupted enrollment keeps its key and finishes by fingerprint", async () => {
    mode = "down";
    expect(await run(["agent", "enroll", "shop/builder"], env(owner))).toBe(1);
    expect(errText).toContain("the new key is kept");
    expect(keys.loadPending(dir, "shop", "builder")).toBeDefined();
    mode = "ok";
    out = "";
    expect(await run(["agent", "enroll", "shop/builder"], env(owner))).toBe(EXIT_OK);
    expect(keys.load(dir, "shop", "builder")?.device_id).toBe("D7");
    expect(keys.loadSession(dir, "A1")?.token).toBe("tok");
    expect(devices).toHaveLength(1);
  });

  test("the environment wins and a login stays with its server", () => {
    const login = (server: string) => ({
      server,
      token: "tok-a",
      device_id: "D",
      username: "alex",
      ca_file: "/etc/a.pem",
    });
    expect(pick(login("https://a.example"), "https://b.example", undefined, undefined)).toEqual({
      server: "https://b.example",
      token: undefined,
      ca: undefined,
    });
    expect(pick(login("https://a.example"), "https://b.example", "tok-b", undefined).token).toBe(
      "tok-b",
    );
    const same = pick(login("https://a.example"), "https://A.example:443/", undefined, undefined);
    expect([same.token, same.ca]).toEqual(["tok-a", "/etc/a.pem"]);
    expect(pick(login("https://a.example"), undefined, undefined, undefined).server).toBe(
      "https://a.example",
    );
    expect(() => pick(undefined, undefined, undefined, undefined)).toThrow();
    expect(absoluteCa("package.json").endsWith("/package.json")).toBe(true);
    expect(() => absoluteCa("no/such/ca.pem")).toThrow();
  });
});
