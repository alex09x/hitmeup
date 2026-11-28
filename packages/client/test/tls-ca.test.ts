/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A real TLS handshake with a private CA (crates/hitmeup-client/tests/tls.rs)
// and a CA path that is a pipe (tests/ca.rs): with the CA file the client's
// requests and its event stream reach an HTTPS server; without it the
// handshake fails before anything is sent. A pipe is refused at once.

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, ClientError, EventStream, readCa } from "../src/index.ts";

const dir = mkdtempSync(join(tmpdir(), "hmu-tls-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function openssl(args: string[]): void {
  const r = Bun.spawnSync(["openssl", ...args], { cwd: dir, stdout: "ignore", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`openssl ${args[0]}: ${r.stderr.toString()}`);
}

// A CA, and a leaf for 127.0.0.1 signed by it (an IP SAN: on some hosts
// `localhost` resolves only to ::1 while the server listens on IPv4).
// Its own config: the system's openssl.cnf may add extensions of its own
// (a second basicConstraints makes the CA invalid).
writeFileSync(
  join(dir, "pki.cnf"),
  [
    "[req]",
    "distinguished_name=dn",
    "[dn]",
    "[ca]",
    "basicConstraints=critical,CA:TRUE",
    "keyUsage=critical,keyCertSign,cRLSign",
    "subjectKeyIdentifier=hash",
    "[leaf]",
    "basicConstraints=CA:FALSE",
    "subjectAltName=IP:127.0.0.1",
    "",
  ].join("\n"),
);
const EC = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
const CNF = ["-config", "pki.cnf"];
openssl(
  ["req", "-x509", ...EC, ...CNF, "-extensions", "ca", "-subj", "/CN=hmu test CA"].concat([
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
    "-days",
    "1",
  ]),
);
openssl([
  "req",
  ...EC,
  ...CNF,
  "-subj",
  "/CN=127.0.0.1",
  "-keyout",
  "leaf.key",
  "-out",
  "leaf.csr",
]);
openssl(
  [
    "x509",
    "-req",
    "-in",
    "leaf.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
  ].concat(["-extfile", "pki.cnf", "-extensions", "leaf", "-out", "leaf.pem", "-days", "1"]),
);
const caFile = join(dir, "ca.pem");

// Without a token the server's own error comes back, for a request and for
// the stream's upgrade alike: proof that the request crossed TLS.
const required = { error: { code: "auth.required", message: "Sign in first." } };
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  tls: {
    cert: readFileSync(join(dir, "leaf.pem"), "utf8"),
    key: readFileSync(join(dir, "leaf.key"), "utf8"),
  },
  fetch: () => Response.json(required, { status: 401 }),
  websocket: { message() {} },
});
afterAll(() => server.stop(true));
const origin = `https://127.0.0.1:${server.port}`;

async function thrown(p: Promise<unknown>): Promise<ClientError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ClientError) return e;
    throw e;
  }
  throw new Error("no error");
}

describe("TLS with a private CA", () => {
  test("a request reaches the server with the CA and fails the handshake without it", async () => {
    const r = await new Client(origin, { caFile }).request("GET", "/v1/me");
    expect(r.status).toBe(401);
    expect(((await r.json()) as typeof required).error.code).toBe("auth.required");
    const e = await thrown(new Client(origin).request("GET", "/v1/me"));
    expect(e.kind).toBe("transport");
  });

  test("the event stream opens over TLS with the CA and fails the handshake without it", async () => {
    const e = await thrown(EventStream.open(new Client(origin, { caFile })));
    expect([e.kind, e.code]).toEqual(["server", "auth.required"]);
    const bare = await thrown(EventStream.open(new Client(origin)));
    expect(bare.kind).toBe("transport");
  });
});

test("a CA path that is a pipe is refused without waiting", () => {
  const fifo = join(dir, "fifo.pem");
  expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
  // No writer: a blocking open would wait for ever.
  expect(() => readCa(fifo)).toThrow(/not a plain file/);
});
