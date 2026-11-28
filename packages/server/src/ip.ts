/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// IP addresses as numbers, for the egress policy (Rust's std::net::IpAddr):
// strict text forms only, IPv4 dotted quads and IPv6 with `::` and an
// embedded IPv4 tail.

/** An address: its family and its value. */
export interface Ip {
  v: 4 | 6;
  n: bigint;
}

const V4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** `s` as an IPv4 value, as Rust parses it (no leading zeros, each octet at most 255). */
function v4(s: string): bigint | null {
  const m = V4.exec(s);
  if (m === null) return null;
  let n = 0n;
  for (const part of m.slice(1)) {
    if (part.length > 1 && part.startsWith("0")) return null;
    const o = Number(part);
    if (o > 255) return null;
    n = (n << 8n) | BigInt(o);
  }
  return n;
}

/** `s` as an IPv6 value. */
function v6(s: string): bigint | null {
  // An IPv4 tail takes the last two groups.
  let tail: bigint[] = [];
  let body = s;
  const at = s.lastIndexOf(":");
  if (s.slice(at + 1).includes(".")) {
    const n = v4(s.slice(at + 1));
    if (n === null) return null;
    tail = [n >> 16n, n & 0xffffn];
    const pre = s.slice(0, at + 1);
    body = pre.endsWith("::") ? pre : s.slice(0, at);
  }
  const parts = body.split("::");
  if (parts.length > 2) return null;
  const groups = (p: string) => (p === "" ? [] : p.split(":"));
  const hex = (g: string) => (/^[0-9a-fA-F]{1,4}$/.test(g) ? BigInt(`0x${g}`) : null);
  const left = groups(parts[0] ?? "").map(hex);
  const right = parts.length === 2 ? groups(parts[1] ?? "").map(hex) : [];
  if (left.includes(null) || right.includes(null)) return null;
  const fill = 8 - tail.length - left.length - right.length;
  // Without `::` the groups are all there; with it, `::` stands for at least one.
  if (parts.length === 1 ? fill !== 0 : fill < 1) return null;
  const zeros = new Array<bigint>(parts.length === 2 ? fill : 0).fill(0n);
  const all = [...(left as bigint[]), ...zeros, ...(right as bigint[]), ...tail];
  return all.reduce((n, g) => (n << 16n) | g, 0n);
}

/** `s` as an address, or null when it is not one. */
export function parseIp(s: string): Ip | null {
  const four = v4(s);
  if (four !== null) return { v: 4, n: four };
  if (!s.includes(":")) return null;
  const six = v6(s);
  return six === null ? null : { v: 6, n: six };
}

/** The address an IPv4-mapped (`::ffff:a.b.c.d`) IPv6 address stands for. */
export function canonical(ip: Ip): Ip {
  if (ip.v === 6 && ip.n >> 32n === 0xffffn) return { v: 4, n: ip.n & 0xffffffffn };
  return ip;
}

/** The text form of `ip`, as Rust prints it: IPv6 in its shortest form, an IPv4-mapped one as `::ffff:a.b.c.d`. */
export function ipText(ip: Ip): string {
  if (ip.v === 4) return [24n, 16n, 8n, 0n].map((s) => String((ip.n >> s) & 0xffn)).join(".");
  if (ip.n >> 32n === 0xffffn) return `::ffff:${ipText({ v: 4, n: ip.n & 0xffffffffn })}`;
  const g = [...Array(8).keys()].map((i) => Number((ip.n >> BigInt(112 - 16 * i)) & 0xffffn));
  // The longest run of two or more zero groups becomes `::`.
  let best = -1;
  let len = 0;
  for (let i = 0; i < 8; ) {
    if (g[i] !== 0) {
      i += 1;
      continue;
    }
    let j = i;
    while (j < 8 && g[j] === 0) j += 1;
    if (j - i > len && j - i >= 2) [best, len] = [i, j - i];
    i = j;
  }
  const hex = (xs: number[]) => xs.map((x) => x.toString(16)).join(":");
  if (best < 0) return hex(g);
  return `${hex(g.slice(0, best))}::${hex(g.slice(best + len))}`;
}
