/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The live preview's guard (test/preview/guard.ts): open on loopback, a token
// anywhere else, and its WebSocket only from its own page.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isLoopback,
  PreviewGuard,
  previewCommand,
  previewTls,
  SAY_HEADER,
} from "./preview/guard.ts";

test("off loopback the preview serves over TLS only", async () => {
  expect(previewTls(new PreviewGuard("127.0.0.1"), undefined, undefined)).toBeUndefined();
  const off = new PreviewGuard("0.0.0.0");
  expect(previewTls(off, undefined, undefined)).toBeInstanceOf(Error);
  expect(previewTls(off, "/c.pem", undefined)).toBeInstanceOf(Error);
  // Files that are not there, or not PEM: said before anything starts.
  expect(previewTls(off, "/no/c.pem", "/no/k.pem")).toBeInstanceOf(Error);
  const dir = mkdtempSync(join(tmpdir(), "hmu-preview-tls-"));
  try {
    const pair = (name: string) =>
      Bun.spawnSync(
        [
          "openssl",
          "req",
          "-x509",
          "-newkey",
          "ec",
          "-pkeyopt",
          "ec_paramgen_curve:prime256v1",
        ].concat(["-nodes", "-subj", "/CN=p", "-keyout", `${name}k.pem`, "-out", `${name}c.pem`]),
        { cwd: dir, stdout: "ignore", stderr: "ignore" },
      ).exitCode;
    expect(pair("")).toBe(0);
    expect(pair("other-")).toBe(0);
    writeFileSync(join(dir, "bad.pem"), "not a certificate");
    expect(previewTls(off, join(dir, "bad.pem"), join(dir, "k.pem"))).toBeInstanceOf(Error);
    // A key of another certificate.
    expect(previewTls(off, join(dir, "c.pem"), join(dir, "other-k.pem"))).toBeInstanceOf(Error);
    const tls = previewTls(off, join(dir, "c.pem"), join(dir, "k.pem"));
    if (tls instanceof Error || tls === undefined) throw new Error("no TLS");
    // What it gives serves HTTPS as the preview does; plain HTTP gets no page.
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls,
      fetch: (req) =>
        new Response(off.allows(req) ? "page" : "no", { status: off.allows(req) ? 200 : 403 }),
    });
    try {
      const base = `127.0.0.1:${server.port}/?t=${off.token}`;
      const https = await fetch(`https://${base}`, { tls: { rejectUnauthorized: false } });
      expect(https.status).toBe(200);
      expect(await https.text()).toBe("page");
      const plain = await fetch(`http://${base}`).then(
        (r) => r.status,
        () => 0,
      );
      expect(plain).not.toBe(200);
    } finally {
      server.stop(true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the page may ask only its desks and its looks, one command at a time", () => {
  for (const k of ["desk_start", "desk", "desk_stop", "appearance", "star", "hello"]) {
    const line = JSON.stringify({ k, desk: 1, cmd: { c: "refresh" } });
    expect(previewCommand(line)).toBe(line);
  }
  // A desk's command that names none.
  expect(previewCommand(JSON.stringify({ k: "desk", desk: 1 }))).toBeUndefined();
  expect(previewCommand(JSON.stringify({ k: "desk", desk: 1, cmd: { c: " " } }))).toBeUndefined();
  for (const line of [
    JSON.stringify({ k: "stage_ca", req: 1, path: "/etc/passwd" }),
    JSON.stringify({ k: "commit", req: 1 }),
    JSON.stringify({ k: "signin", cmd: { c: "begin", attempt: 1, ca_file: "/x" } }),
    JSON.stringify({ k: "hand_over", req: 1 }),
    JSON.stringify({
      k: "desk",
      desk: 1,
      cmd: { c: "upload", project: "P", file: 1, path: "/etc/passwd", size: 1 },
    }),
    `${JSON.stringify({ k: "desk", desk: 1 })}\n${JSON.stringify({ k: "stage_ca", req: 1 })}`,
    "not json",
  ])
    expect(previewCommand(line)).toBeUndefined();
});

const at = (url: string, origin?: string) =>
  new Request(url, origin === undefined ? {} : { headers: { origin } });

test("loopback is the machine itself", () => {
  for (const h of ["127.0.0.1", "127.1.2.3", "::1", "[::1]", "0:0:0:0:0:0:0:1"])
    expect(isLoopback(h)).toBe(true);
  // A name (localhost too: it is resolved) or an address that is not one asks the token.
  for (const h of [
    "localhost",
    "0.0.0.0",
    "192.0.2.7",
    "::",
    "example.test",
    "127.0.0.1.example.test",
    "127.999.0.1",
    "fe80::1%eth0",
  ])
    expect(isLoopback(h)).toBe(false);
  // A request to the open preview may name it localhost.
  expect(new PreviewGuard("127.0.0.1").allows(at("http://localhost:8471/"))).toBe(true);
});

test("on loopback the page is open, and the WebSocket takes only its own page", () => {
  const g = new PreviewGuard("127.0.0.1");
  expect(g.token).toBeUndefined();
  expect(g.allows(at("http://127.0.0.1:8471/"))).toBe(true);
  expect(g.ownPage(at("http://127.0.0.1:8471/net", "http://127.0.0.1:8471"))).toBe(true);
  // Another site in the same browser, or no page at all.
  expect(g.ownPage(at("http://127.0.0.1:8471/net", "https://evil.test"))).toBe(false);
  expect(g.ownPage(at("http://127.0.0.1:8471/net"))).toBe(false);
  // Another site's name made to point at this machine: refused, its own Origin and all.
  expect(g.allows(at("http://rebound.evil.test:8471/"))).toBe(false);
  expect(g.ownPage(at("http://rebound.evil.test:8471/net", "http://rebound.evil.test:8471"))).toBe(
    false,
  );
  // /say: a POST with its header only (no other site's page can send that without asking first).
  const say = (method: string, header: boolean) =>
    new Request("http://127.0.0.1:8471/say", {
      method,
      headers: header ? { [SAY_HEADER]: "1" } : {},
    });
  expect(g.maySay(say("POST", true))).toBe(true);
  expect(g.maySay(say("POST", false))).toBe(false);
  expect(g.maySay(say("GET", true))).toBe(false);
  expect(g.maySay(say("GET", false))).toBe(false);
});

test("anywhere else, nothing without the token", () => {
  const g = new PreviewGuard("0.0.0.0", "secret-token");
  expect(g.token).toBe("secret-token");
  expect(g.allows(at("http://192.0.2.7:8471/"))).toBe(false);
  expect(g.allows(at("http://192.0.2.7:8471/?t=wrong"))).toBe(false);
  expect(g.allows(at("http://192.0.2.7:8471/say?t=secret-token"))).toBe(true);
  const own = "http://192.0.2.7:8471";
  expect(g.ownPage(at(`${own}/net?t=secret-token`, own))).toBe(true);
  expect(g.ownPage(at(`${own}/net`, own))).toBe(false);
  expect(g.ownPage(at(`${own}/net?t=secret-token`, "https://evil.test"))).toBe(false);
  expect(() => new PreviewGuard("0.0.0.0", "")).toThrow();
  // A token of its own each start.
  expect(new PreviewGuard("0.0.0.0").token).not.toBe(new PreviewGuard("0.0.0.0").token);
});

test("a real server on loopback answers only by a loopback name", async () => {
  const g = new PreviewGuard("127.0.0.1");
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => new Response(null, { status: g.allows(req) ? 204 : 403 }),
  });
  try {
    const by = (host: string) =>
      fetch(`http://127.0.0.1:${server.port}/`, { headers: { host: `${host}:${server.port}` } });
    expect((await by("127.0.0.1")).status).toBe(204);
    expect((await by("localhost")).status).toBe(204);
    // Another site's name made to point at this machine.
    expect((await by("rebound.evil.test")).status).toBe(403);
  } finally {
    server.stop(true);
  }
});
