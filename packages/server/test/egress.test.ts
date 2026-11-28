/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Where hmud may send project-chosen requests (hitmeup-server egress.rs
// tests): internal addresses are closed to their exact edges, only the
// server owner opens a range, every resolved address is checked.

import { expect, test } from "bun:test";
import { internal, isLocalhost, newEgress, permits, resolve } from "../src/egress.ts";
import { type Ip, ipText, parseIp } from "../src/ip.ts";

const ip = (s: string): Ip => {
  const a = parseIp(s);
  if (a === null) throw new Error(`not an address: ${s}`);
  return a;
};

test("internal addresses are closed by default", () => {
  for (const a of [
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.2.10",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fc00::1",
    "fe80::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "2002:7f00:1::",
  ]) {
    expect([a, internal(ip(a))]).toEqual([a, true]);
    expect([a, permits(newEgress([]), ip(a))]).toEqual([a, false]);
  }
  for (const a of ["8.8.8.8", "1.1.1.1", "2606:4700::1111"])
    expect([a, permits(newEgress([]), ip(a))]).toEqual([a, true]);
});

test("special-use ranges are closed to the exact boundary", () => {
  const closed = [
    "198.18.0.0",
    "198.19.255.255",
    "192.88.99.0",
    "192.88.99.255",
    "192.0.0.0",
    "192.0.0.255",
    "100.64.0.0",
    "100.127.255.255",
    "240.0.0.0",
    "::",
    "::1",
    "::8.8.8.8",
    "0:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "64:ff9b::808:808",
    "64:ff9b:1::1",
    "100::",
    "100::ffff:ffff:ffff:ffff",
    "2001::",
    "2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff",
    "2001:db8::1",
    "3fff::",
    "3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff",
    "5f00::1",
    "fc00::",
    "fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "fe80::",
    "febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
    "fec0::",
    "feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff",
  ];
  for (const a of closed) expect([a, internal(ip(a))]).toEqual([a, true]);
  const open = [
    "198.17.255.255",
    "198.20.0.0",
    "192.88.98.255",
    "192.88.100.0",
    "192.0.1.0",
    "100.63.255.255",
    "100.128.0.0",
    "223.255.255.255",
    "1::",
    "64:ff9a:ffff:ffff:ffff:ffff:ffff:ffff",
    "100:0:0:1::",
    "2001:200::",
    "2001:dba::",
    "3ffe:ffff::",
    "3fff:1000::",
    "5eff:ffff::",
    "5f01::",
    "fbff:ffff::",
  ];
  for (const a of open) expect([a, internal(ip(a))]).toEqual([a, false]);
});

test("only the server owner opens a range", () => {
  const e = newEgress(["192.168.2.0/24", "127.0.0.1"]);
  expect(permits(e, ip("192.168.2.77"))).toBe(true);
  expect(permits(e, ip("192.168.3.1"))).toBe(false);
  expect(permits(e, ip("127.0.0.1"))).toBe(true);
  // The mapped form too.
  expect(permits(e, ip("::ffff:127.0.0.1"))).toBe(true);
  expect(permits(e, ip("127.0.0.2"))).toBe(false);
  expect(permits(e, ip("169.254.169.254"))).toBe(false);
  for (const bad of ["nope", "10.0.0.0/33", "fe80::/129"]) expect(() => newEgress([bad])).toThrow();
});

test("addresses parse strictly and print in their short form", () => {
  for (const bad of [
    "1.2.3",
    "01.2.3.4",
    "256.1.1.1",
    "1::2::3",
    ":1::",
    "1:2:3:4:5:6:7:8:9",
    "g::1",
    "::ffff:1.2.3",
  ]) {
    expect([bad, parseIp(bad)]).toEqual([bad, null]);
  }
  expect(ipText(ip("::ffff:127.0.0.1"))).toBe("::ffff:127.0.0.1");
  expect(ipText(ip("2001:db8:0:0:1:0:0:1"))).toBe("2001:db8::1:0:0:1");
  expect(ipText(ip("1:2:3:4:5:6:7:8"))).toBe("1:2:3:4:5:6:7:8");
  expect(ipText(ip("10.0.0.1"))).toBe("10.0.0.1");
});

test("a URL is checked against every address", async () => {
  const e = newEgress([]);
  for (const u of [
    "http://127.0.0.1:9/x",
    "http://[::1]/",
    "http://169.254.169.254/latest/meta-data/",
    "http://localhost:9/",
    "http://user:pw@example.com/",
    "ftp://example.com/",
  ]) {
    expect(resolve(e, u)).rejects.toBeDefined();
  }
  const open = newEgress(["127.0.0.0/8", "::1"]);
  const r = await resolve(open, "http://127.0.0.1:9/x");
  expect([r.host, r.addrs.length, r.port]).toEqual(["127.0.0.1", 1, 9]);
});

test("localhost is the loopback without asking DNS", async () => {
  const open = newEgress(["127.0.0.0/8", "::1"]);
  for (const u of ["http://localhost:9/", "http://LocalHost.:9/", "http://peer.localhost:9/"]) {
    const r = await resolve(open, u);
    expect(r.addrs.map(ipText)).toEqual(["127.0.0.1", "::1"]);
  }
  // Still closed by default: the loopback is an internal address.
  expect(resolve(newEgress([]), "http://localhost:9/")).rejects.toMatchObject({ refused: true });
  expect(isLocalhost("localhost.example.com")).toBe(false);
  expect(isLocalhost("mylocalhost")).toBe(false);
});
