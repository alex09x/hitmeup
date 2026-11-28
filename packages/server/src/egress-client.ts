/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// A POST to a project-chosen URL (hitmeup-server egress.rs Egress::client):
// it connects only to the addresses the egress policy checked (a fixed
// lookup, so a second DNS answer cannot move it), uses no proxy, follows no
// redirect and gives up after a timeout. TLS still checks the URL's host.

import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import type { Resolved } from "./egress.ts";
import { ipText } from "./ip.ts";

/** A status as reqwest shows it: `500 Internal Server Error`. */
export const statusText = (s: number) => `${s} ${http.STATUS_CODES[s] ?? "<unknown status code>"}`;

/** What the peer answered. */
export interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  /** The body, at most `maxBody` bytes of it. */
  text: string;
}

/** POST `body` to `url`, connected to `to`'s checked addresses only. */
export function postPinned(
  url: string,
  to: Resolved,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  maxBody = 1 << 20,
): Promise<Answer> {
  const lib = new URL(url).protocol === "https:" ? https : http;
  const addrs = to.addrs.map((a) => ({ address: ipText(a), family: a.v }));
  const lookup: LookupFunction = (_host, o, cb) => {
    const first = addrs[0];
    if (o.all === true) cb(null, addrs);
    else if (first !== undefined) cb(null, first.address, first.family);
    else cb(new Error("no checked address"), "", 0);
  };
  return new Promise((done, fail) => {
    const req = lib.request(
      url,
      {
        method: "POST",
        headers: { ...headers, "content-length": String(Buffer.byteLength(body)) },
        timeout: timeoutMs,
        lookup,
        agent: false,
      },
      (res) => {
        const parts: Buffer[] = [];
        let size = 0;
        res.on("data", (d: Buffer) => {
          size += d.length;
          if (size <= maxBody) parts.push(d);
        });
        res.on("end", () =>
          done({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(parts).toString("utf8"),
          }),
        );
        res.on("error", fail);
      },
    );
    req.on("timeout", () => req.destroy(new Error("no answer in time")));
    req.on("error", fail);
    req.end(body);
  });
}
