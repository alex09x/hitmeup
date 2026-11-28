/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The HTTP client against a local test server: the headers it sends, where
// it refuses to send them, and how it reads errors and bodies (the tests of
// client.rs, error.rs and messaging.rs).

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CA_MAX, Client, ClientError, gatewayDown, readCa, segment } from "../src/index.ts";

const device = {
  id: "D",
  name: "n",
  client: "c",
  kind: "cli",
  created_at: "t",
  last_seen_at: null,
  current: true,
};
const denied = { error: { code: "auth.invalid", message: "Bad token.", hint: "Log in again." } };

// Copies: Bun may reuse a Request once its handler has answered.
const seen: { url: string; headers: Headers }[] = [];
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    seen.push({ url: req.url, headers: new Headers(req.headers) });
    const path = new URL(req.url).pathname;
    if (path === "/v1/me/devices") return Response.json({ items: [{ ...device, extra: 1 }] });
    if (path === "/v1/denied") return Response.json(denied, { status: 401 });
    if (path === "/v1/proxy") return new Response("<html>", { status: 502 });
    if (path === "/v1/moved") return Response.redirect("https://elsewhere.example/v1/me", 302);
    if (path === "/v1/empty") return new Response(null, { status: 204 });
    if (path.startsWith("/v1/projects/p/blobs/")) return new Response("x".repeat(100));
    return Response.json({ ok: true, path });
  },
});
afterAll(() => server.stop(true));
const origin = `http://127.0.0.1:${server.port}`;
const client = new Client(origin).withToken("hmu_secret");

async function thrown(p: Promise<unknown>): Promise<ClientError> {
  try {
    await p;
  } catch (e) {
    return e as ClientError;
  }
  throw new Error("no error");
}

describe("client", () => {
  test("only an HTTPS origin, or plain HTTP on loopback", () => {
    expect(new Client("https://hmu.example.com:443/").server).toBe("https://hmu.example.com");
    expect(() => new Client("http://hmu.example.com")).toThrow(ClientError);
    expect(() => new Client("https://u:p@hmu.example.com")).toThrow(/credentials/);
    expect(client.token).toBe("hmu_secret");
    expect(new Client(origin).token).toBeUndefined();
  });

  test("every request carries the version and the bearer token", async () => {
    await client.call("GET", "/v1/anything");
    const req = seen.at(-1) as { headers: Headers };
    expect(req.headers.get("Hmu-Version")).toBe("1");
    expect(req.headers.get("Authorization")).toBe("Bearer hmu_secret");
    expect(req.headers.get("User-Agent")).toMatch(/^hitmeup-client\//);
  });

  test("a path that leaves the origin is refused before anything is sent", async () => {
    const count = seen.length;
    for (const p of ["//evil.example/x", "v1/me", "/\\evil"]) {
      expect((await thrown(client.call("GET", p))).code).toBe("client.config");
    }
    expect(seen.length).toBe(count);
    // An @ in the path stays a path on this origin.
    expect(client.url("/@evil.example").host).toBe(`127.0.0.1:${server.port}`);
  });

  test("server errors keep their body; proxies and redirects are protocol errors", async () => {
    const e = await thrown(client.call("GET", "/v1/denied"));
    expect(e.kind).toBe("server");
    expect(e.server).toMatchObject({ code: "auth.invalid", status: 401, hint: "Log in again." });
    expect(e.isAuth).toBe(true);
    expect(e.message).toBe("auth.invalid: Bad token. Log in again.");
    const proxy = await thrown(client.call("GET", "/v1/proxy"));
    expect(proxy.message).toBe(
      "unexpected reply from the server: HTTP 502 Bad Gateway without an error body",
    );
    expect(proxy.gatewayDown).toBe(true);
    expect((await thrown(client.call("GET", "/v1/moved"))).kind).toBe("protocol");
    expect(seen.at(-1)?.url).toContain("/v1/moved");
  });

  test("typed replies, empty replies and size limits", async () => {
    expect(await client.devices()).toEqual([device]);
    const body = { body: { a: 1 }, idempotencyKey: "k1" };
    expect(await client.call("POST", "/v1/empty", body)).toBeUndefined();
    expect(seen.at(-1)?.headers.get("Idempotency-Key")).toBe("k1");
    expect((await client.downloadBlob("p", "abc", 100)).length).toBe(100);
    expect((await thrown(client.downloadBlob("p", "abc", 99))).message).toContain(
      "larger than 99 bytes",
    );
    const down = await thrown(new Client("http://127.0.0.1:1").call("GET", "/v1/me"));
    expect(down.kind).toBe("transport");
    expect(down.message.startsWith("cannot reach the server: ")).toBe(true);
  });

  test("a proxy answering for a server that is down is told apart", () => {
    for (const s of ["502 Bad Gateway", "503 Service Unavailable", "504 Gateway Timeout"]) {
      expect(gatewayDown(`HTTP ${s} without an error body`)).toBe(true);
    }
    expect(gatewayDown("HTTP 404 Not Found without an error body")).toBe(false);
    expect(gatewayDown("HTTP 500 Internal Server Error without an error body")).toBe(false);
    expect(ClientError.transport("HTTP 503 x without an error body").gatewayDown).toBe(false);
  });

  test("segments are percent-encoded", () => {
    expect(segment("#ops")).toBe("%23ops");
    expect(segment("dm:@a,@b")).toBe("dm%3A%40a%2C%40b");
    expect(segment("01JD7k_x-y.z~")).toBe("01JD7k_x-y.z~");
    expect(segment("é")).toBe("%C3%A9");
  });

  test("a CA file is a bounded plain file", () => {
    const dir = mkdtempSync(join(tmpdir(), "hmu-ca-"));
    const ok = join(dir, "ca.pem");
    writeFileSync(ok, "-----BEGIN CERTIFICATE-----\n");
    expect(readCa(ok).length).toBe(28);
    const big = join(dir, "big.pem");
    writeFileSync(big, new Uint8Array(CA_MAX + 1));
    expect(() => readCa(big)).toThrow(/over 1024 KiB/);
    expect(() => readCa(dir)).toThrow(/not a plain file/);
    expect(() => readCa(join(dir, "missing"))).toThrow(/cannot read/);
  });
});
