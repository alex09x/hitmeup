/*
 * hitmeup — Messenger and delivery system for agents
 * Copyright (c) 2026 Alexander Panasenko
 *
 * Contact: alex@prod.codes
 * Author: https://prod.codes/about/
 * Project: https://hitmeup.sh
 * SPDX-License-Identifier: MIT OR Apache-2.0
 */

// The output kept in the worker's pipes: one growing buffer, a view per read.

import { expect, test } from "bun:test";
import { OutputBuffer } from "../src/output-buffer.ts";

test("a view holds the bytes so far, and an earlier view stays as it was after growth", () => {
  const out = new OutputBuffer();
  expect(out.view().length).toBe(0);
  out.push(Buffer.from("abc"));
  const first = out.view();
  expect(first.toString()).toBe("abc");
  const big = Buffer.alloc(200_000, "x");
  out.push(big);
  out.push(Buffer.from("end"));
  expect(first.toString()).toBe("abc");
  const all = out.view();
  expect(all.length).toBe(3 + 200_000 + 3);
  expect(all.subarray(0, 4).toString()).toBe("abcx");
  expect(all.subarray(-4).toString()).toBe("xend");
});

test("many small chunks are read in order and a read does not copy", () => {
  const out = new OutputBuffer();
  let want = "";
  for (let i = 0; i < 5000; i++) {
    const s = `line ${i}\n`;
    want += s;
    out.push(Buffer.from(s));
    if (i % 500 === 0) expect(out.view().toString()).toBe(want);
  }
  expect(out.view().toString()).toBe(want);
  const a = out.view();
  const b = out.view();
  expect(a.buffer).toBe(b.buffer);
  expect(a.byteOffset).toBe(b.byteOffset);
});
