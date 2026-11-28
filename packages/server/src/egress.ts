/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Where hmud may send requests that a project chose (hitmeup-server
// egress.rs). A project admin is not the server's network admin: by default
// hmud never connects to loopback, link-local (cloud metadata), private,
// shared (CGNAT), benchmarking, multicast, unspecified or any other
// special-use address that is not globally reachable, IPv4-mapped IPv6 forms
// included. Only the SERVER owner opens a range (`egress_allow`, env
// `HMUD_EGRESS_ALLOW`). hmud resolves the host itself and checks EVERY
// address; redirects are never followed.

import { lookup } from "node:dns/promises";
import { canonical, type Ip, ipText, parseIp } from "./ip.ts";

/** An address range (`a.b.c.d/n` or `x::/n`). */
export interface Net {
  ip: Ip;
  prefix: number;
}

/** Parse `a.b.c.d/n`, `x::/n` or a bare address (one host). */
export function parseNet(s: string): Net {
  const bad = () => new Error(`${JSON.stringify(s)} is not an address range (like 192.168.2.0/24)`);
  const t = s.trim();
  const slash = t.indexOf("/");
  const ip = parseIp(slash < 0 ? t : t.slice(0, slash));
  if (ip === null) throw bad();
  const max = ip.v === 4 ? 32 : 128;
  let prefix = max;
  if (slash >= 0) {
    const p = t.slice(slash + 1);
    if (!/^\d{1,3}$/.test(p)) throw bad();
    prefix = Number(p);
  }
  if (prefix > max) throw bad();
  return { ip, prefix };
}

function contains(net: Net, ip: Ip): boolean {
  if (net.ip.v !== ip.v) return false;
  const bits = BigInt(net.ip.v === 4 ? 32 : 128);
  const shift = bits - BigInt(net.prefix);
  return net.ip.n >> shift === ip.n >> shift;
}

/** Whether `host` is `localhost` or a name under it (RFC 6761), in any case, with or without the final dot. */
export function isLocalhost(host: string): boolean {
  const h = (host.endsWith(".") ? host.slice(0, -1) : host).toLowerCase();
  return h === "localhost" || h.endsWith(".localhost");
}

const within = (n: bigint, from: bigint, to: bigint) => n >= from && n <= to;

/** Whether `ip` is closed by default (not a public internet address). */
export function internal(raw: Ip): boolean {
  const ip = canonical(raw);
  const n = ip.n;
  if (ip.v === 4) {
    const o = [24n, 16n, 8n, 0n].map((s) => Number((n >> s) & 0xffn));
    const [a = 0, b = 0, c = 0] = o;
    return (
      a === 127 || // loopback
      a === 10 ||
      (a === 172 && b >= 16 && b < 32) ||
      (a === 192 && b === 168) || // private
      (a === 169 && b === 254) || // link-local
      a === 0 || // unspecified and "this network"
      (a >= 224 && a < 240) || // multicast
      n === 0xffffffffn || // broadcast
      (a === 192 && b === 0 && c === 2) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113) || // documentation
      (a === 100 && b >= 64 && b < 128) || // shared, CGNAT
      (a === 192 && b === 0 && c === 0) || // IETF protocol assignments
      (a === 192 && b === 88 && c === 99) || // 6to4 relay anycast (deprecated)
      (a === 198 && (b & 0xfe) === 18) || // 198.18.0.0/15 benchmarking
      a >= 240 // reserved
    );
  }
  // IANA IPv6 special-purpose registry: everything not globally reachable,
  // plus the forms that wrap an IPv4 address.
  const s = [...Array(8).keys()].map((i) => Number((n >> BigInt(112 - 16 * i)) & 0xffffn));
  const [s0 = 0, s1 = 0, s2 = 0, s3 = 0] = s;
  return (
    s0 === 0 || // ::/16: unspecified, loopback, IPv4-compatible, translated
    (s0 & 0xff00) === 0xff00 || // multicast
    (s0 === 0x0064 && s1 === 0xff9b) || // NAT64 64:ff9b::/32
    (s0 === 0x0100 && s1 === 0 && s2 === 0 && s3 === 0) || // discard-only 100::/64
    (s0 === 0x2001 && s1 < 0x0200) || // IETF protocol assignments 2001::/23 (Teredo too)
    (s0 === 0x2001 && s1 === 0x0db8) || // documentation
    s0 === 0x2002 || // 6to4: wraps an IPv4 address
    (s0 === 0x3fff && s1 < 0x1000) || // documentation 3fff::/20
    s0 === 0x5f00 || // SRv6 SIDs 5f00::/16
    (s0 & 0xfe00) === 0xfc00 || // unique local
    within(BigInt(s0), 0xfe80n, 0xfebfn) || // link-local
    within(BigInt(s0), 0xfec0n, 0xfeffn) // site-local (deprecated)
  );
}

/** Why a URL can't be sent to: `refused` by the policy (or malformed), or not reachable now (DNS). */
export interface Denied {
  refused: boolean;
  why: string;
}

/** The server owner's egress policy. */
export interface Egress {
  allow: Net[];
}

/** The policy of the configured ranges. */
export const newEgress = (ranges: readonly string[]): Egress => ({ allow: ranges.map(parseNet) });

/** Whether hmud may connect to `ip`. */
export function permits(e: Egress, raw: Ip): boolean {
  const ip = canonical(raw);
  return !internal(ip) || e.allow.some((n) => contains(n, ip));
}

/** A host and the checked addresses to connect it to, in the resolver's order. */
export interface Resolved {
  host: string;
  port: number;
  addrs: Ip[];
}

/**
 * Check `url` (http or https, no credentials) and resolve its host: every
 * address must be permitted. Throws a Denied.
 */
export async function resolve(e: Egress, url: string): Promise<Resolved> {
  const refused = (why: string): Denied => ({ refused: true, why });
  const unreachable = (why: string): Denied => ({ refused: false, why });
  let u: URL;
  try {
    u = new URL(url);
  } catch (err) {
    throw refused(`invalid URL: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:")
    throw refused("the URL must be http or https");
  if (u.username !== "" || u.password !== "")
    throw refused("credentials in the URL are not allowed");
  const host = u.hostname;
  if (host === "") throw refused("the URL has no host");
  const port = u.port === "" ? (u.protocol === "https:" ? 443 : 80) : Number(u.port);
  const bare = host.replace(/^\[/, "").replace(/\]$/, "");
  let addrs: Ip[];
  const literal = parseIp(bare);
  if (literal !== null) addrs = [literal];
  else if (isLocalhost(bare)) {
    // RFC 6761: `localhost` and every name under it is the loopback, never asked of DNS.
    addrs = [
      { v: 4, n: 0x7f000001n },
      { v: 6, n: 1n },
    ];
  } else {
    let found: { address: string }[];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, no) => {
      timer = setTimeout(() => no(new Error("timeout")), 5000);
    });
    try {
      found = await Promise.race([lookup(bare, { all: true, verbatim: true }), late]);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw unreachable(
        why === "timeout" ? `${host} did not resolve in time` : `${host} does not resolve: ${why}`,
      );
    } finally {
      // The lookup answered (or failed) first: the timer must not fire later.
      clearTimeout(timer);
    }
    addrs = found.flatMap((a) => parseIp(a.address) ?? []);
  }
  if (addrs.length === 0) throw unreachable(`${host} has no address`);
  const closed = addrs.find((a) => !permits(e, a));
  if (closed !== undefined) {
    throw refused(
      `${host} resolves to ${ipText(closed)}, an internal address this server does not send to (its owner can allow it: egress_allow)`,
    );
  }
  return { host: bare, port, addrs };
}
