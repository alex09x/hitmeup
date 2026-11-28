/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The board window's trust in a sign-in's CA file (src/shell/board-trust.ts):
// a server whose certificate is signed by the file's CA, for the board's
// host, and is the one Chromium was shown, is trusted; one checked against
// another CA, for another host, or showing another certificate, is not.

import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { caPem, trustedByCa } from "../src/shell/board-trust.ts";

const dir = mkdtempSync(join(tmpdir(), "hmu-board-trust-"));

function openssl(args: string[]): void {
  const r = Bun.spawnSync(["openssl", ...args], { cwd: dir, stdout: "ignore", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`openssl ${args[0]}: ${r.stderr.toString()}`);
}

// Its own config: the system's openssl.cnf may add extensions of its own.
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
    "extendedKeyUsage=serverAuth",
    "subjectAltName=DNS:board.test,IP:127.0.0.1",
    "",
  ].join("\n"),
);
const EC = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes"];
const CNF = ["-config", "pki.cnf"];
for (const name of ["ca", "other"])
  openssl(
    ["req", "-x509", ...EC, ...CNF, "-extensions", "ca", "-subj", `/CN=${name}`].concat([
      "-keyout",
      `${name}.key`,
      "-out",
      `${name}.pem`,
      "-days",
      "1",
    ]),
  );
openssl([
  "req",
  ...EC,
  ...CNF,
  "-subj",
  "/CN=board.test",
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

const pem = (name: string) => readFileSync(join(dir, `${name}.pem`), "utf8");
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  tls: { cert: pem("leaf"), key: readFileSync(join(dir, "leaf.key"), "utf8") },
  fetch: () => new Response("board"),
});
afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});
const port = server.port as number;

test("a server signed by the file's CA, for the board's host, showing that certificate, is trusted", async () => {
  expect(await trustedByCa({ hostname: "127.0.0.1", port }, pem("ca"), pem("leaf"))).toBe(true);
  const named = { hostname: "board.test", port, address: "127.0.0.1" };
  expect(await trustedByCa(named, pem("ca"), pem("leaf"))).toBe(true);
  // A file of several certificates: any of them.
  expect(await trustedByCa(named, pem("other") + pem("ca"), pem("leaf"))).toBe(true);
});

test("another CA, another host, or another certificate than Chromium's: not trusted", async () => {
  const at = { hostname: "127.0.0.1", port };
  expect(await trustedByCa(at, pem("other"), pem("leaf"))).toBe(false);
  expect(
    await trustedByCa(
      { hostname: "evil.test", port, address: "127.0.0.1" },
      pem("ca"),
      pem("leaf"),
    ),
  ).toBe(false);
  // The server is fine, but Chromium was shown a different certificate.
  expect(await trustedByCa(at, pem("ca"), pem("other"))).toBe(false);
  expect(await trustedByCa(at, pem("ca"), "not a certificate")).toBe(false);
  expect(await trustedByCa(at, "no certificate", pem("leaf"))).toBe(false);
  // Its window closed: the check ends, not trusted.
  const gone = new AbortController();
  gone.abort();
  expect(await trustedByCa(at, pem("ca"), pem("leaf"), gone.signal)).toBe(false);
});

test("a CA file is taken only when every certificate in it can be read", () => {
  const two = caPem(`${pem("ca")}junk\n${pem("other")}`);
  expect(typeof two).toBe("string");
  expect((two as string).match(/BEGIN CERTIFICATE/g)?.length).toBe(2);
  expect(caPem("no certificate here")).toBeInstanceOf(Error);
  const broken = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
  expect(caPem(pem("ca") + broken)).toBeInstanceOf(Error);
  // A good one, then one cut short.
  const cut = pem("other").slice(0, pem("other").indexOf("-----END"));
  expect(caPem(pem("ca") + cut)).toBeInstanceOf(Error);
});
