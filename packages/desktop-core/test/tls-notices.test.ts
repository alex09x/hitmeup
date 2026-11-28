/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The certificate notice against a real TLS server (crates/hitmeup-desktop-
// core/tests/tls_notices.rs): a TLS proxy with a private CA in front of a
// test server. Without the CA file, the real errors of a request and of the
// event stream are told apart as "not trusted", and the notices say so; a
// session with the CA file gets through.

import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ClientError, EventStream } from "@hitmeup/client";
import type { Socket } from "bun";
import { offlineLine, signInAgain, signInFailed, untrusted } from "../src/notices.ts";
import { clientOf, type Session } from "../src/session.ts";
import { tempDir } from "./script.ts";
import { server } from "./server.ts";

// openssl and a real server.
setDefaultTimeout(60_000);

/** A CA and a leaf for 127.0.0.1 signed by it, made by openssl in `dir` (its own config: the system's adds nothing). */
function pki(dir: string): void {
  const run = (args: string[]) => {
    const r = Bun.spawnSync(["openssl", ...args], { cwd: dir, stdout: "ignore", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`openssl ${args[0]}: ${r.stderr.toString()}`);
  };
  const cnf = [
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
  ];
  writeFileSync(join(dir, "pki.cnf"), cnf.join("\n"));
  const ec = [
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-config",
    "pki.cnf",
  ];
  run([
    "req",
    "-x509",
    ...ec,
    "-extensions",
    "ca",
    "-subj",
    "/CN=hmu test CA",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
    "-days",
    "1",
  ]);
  run(["req", ...ec, "-subj", "/CN=127.0.0.1", "-keyout", "leaf.key", "-out", "leaf.csr"]);
  run([
    "x509",
    "-req",
    "-in",
    "leaf.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-extfile",
    "pki.cnf",
    "-extensions",
    "leaf",
    "-out",
    "leaf.pem",
    "-days",
    "1",
  ]);
}

/** A TLS proxy on 127.0.0.1 in front of `backend` (`host:port`): its port. */
function tlsProxy(backend: string, dir: string): number {
  const [host, port] = backend.split(":") as [string, string];
  type Conn = { up?: Socket<undefined>; held: Uint8Array[] };
  const l = Bun.listen<Conn>({
    hostname: "127.0.0.1",
    port: 0,
    tls: {
      cert: readFileSync(join(dir, "leaf.pem"), "utf8"),
      key: readFileSync(join(dir, "leaf.key"), "utf8"),
    },
    socket: {
      open(s) {
        s.data = { held: [] };
        void Bun.connect({
          hostname: host,
          port: Number(port),
          socket: {
            data: (_u, bytes) => {
              s.write(bytes);
            },
            close: () => {
              s.end();
            },
            error: () => {
              s.end();
            },
          },
        }).then((up) => {
          s.data.up = up as Socket<undefined>;
          for (const b of s.data.held.splice(0)) up.write(b);
        });
      },
      data(s, bytes) {
        if (s.data.up === undefined) s.data.held.push(new Uint8Array(bytes));
        else s.data.up.write(bytes);
      },
      // A refused handshake closes before `open`: no data then.
      close(s) {
        s.data?.up?.end();
      },
    },
  });
  afterAll(() => l.stop(true));
  return l.port;
}

const session = (srv: string, ca?: string): Session => ({
  server: srv,
  token: "t",
  device_id: "D",
  username: "alex",
  ...(ca ? { ca_file: ca } : {}),
});

async function thrown(p: Promise<unknown>): Promise<ClientError> {
  try {
    await p;
  } catch (e) {
    return e as ClientError;
  }
  throw new Error("no error");
}

test("a private CA is told apart and the CA file gets through", async () => {
  const srv = server();
  const dir = tempDir();
  pki(dir);
  const port = tlsProxy(srv.url.replace(/^http:\/\//, ""), dir);
  const origin = `https://127.0.0.1:${port}`;
  // Without the CA: the real errors of a request and of the stream.
  const plain = clientOf(session(origin));
  const request = (await thrown(plain.me())).message;
  const stream = (await thrown(EventStream.open(plain))).message;
  for (const why of [request, stream]) {
    expect([why, untrusted(why)]).toEqual([why, true]);
    expect(signInFailed(why, origin)).toContain(`(127.0.0.1:${port})`);
    expect(signInAgain(why, origin)).toEndWith("add it below. Nothing was sent.");
    expect(offlineLine(why, origin, 5)).toContain("isn't trusted");
  }
  // With the CA file: through to the server (its own refusal of the test
  // token comes back), which is no certificate notice.
  const e = await thrown(clientOf(session(origin, join(dir, "ca.pem"))).me());
  expect(e.server?.code).toBe("auth.invalid");
  expect(untrusted(e.message)).toBe(false);
});
