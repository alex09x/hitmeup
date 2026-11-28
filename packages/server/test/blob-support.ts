/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// Blob helpers shared by the blob and attachment tests.

import { createHash } from "node:crypto";
import type { Team } from "./team.ts";

export type Bytes = Uint8Array<ArrayBuffer>;

/** Hex SHA-256 of `b`. */
export const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** Deterministic bytes that don't compress (a 32-bit xorshift, four bytes a step). */
export function noise(n: number): Bytes {
  const words = new Uint32Array(Math.ceil(n / 4));
  let x = 0x9e3779b9;
  for (let i = 0; i < words.length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    words[i] = x >>> 0;
  }
  return new Uint8Array(words.buffer, 0, n);
}

/** `PUT` a blob as `token`; the body may be a stream (then `length` declares it). */
export const put = (
  t: Team,
  token: string,
  id: string,
  body: BodyInit,
  mime: string,
  length?: number,
) =>
  t.srv.send(`/v1/projects/shop/blobs/${id}`, {
    method: "PUT",
    headers: {
      "Hmu-Version": "1",
      "content-type": mime,
      authorization: `Bearer ${token}`,
      "content-length": String(length ?? (body as Uint8Array).length),
    },
    body,
  });
